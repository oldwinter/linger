import { describe, expect, it } from "vitest";

import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

import {
  formatQuietCheckTime,
  sanitizeRoutineTitle,
  summarizeQuietPatrol,
} from "./quiet-trace-model";

function makeRoutine(overrides: Partial<TeamHubRoutine> = {}): TeamHubRoutine {
  return {
    cadence: { kind: "every_n_minutes", interval_minutes: 30, timezone: "UTC" },
    created_at: "2026-12-01T00:00:00Z",
    created_by_actor_id: "actor-owner",
    enabled: true,
    id: "rt-1",
    instruction: "Check repository status",
    name: "PR Patrol",
    revision: 1,
    room_id: "room-1",
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

interface AdversarialRoutineTitleCase {
  readonly expected: string;
  readonly input: string;
}

function buildAdversarialRoutineTitleCase(
  letter: string,
  tailLetter: string,
  leadingNoiseRepeats: number,
): AdversarialRoutineTitleCase {
  const input = `${" \t\r\n\u0000\u001f".repeat(leadingNoiseRepeats)}${`${letter} `.repeat(1500)}((([[[***${tailLetter.repeat(2000)}`;
  expect(input.length).toBeGreaterThan(10_000);
  return {
    expected: `${`${letter} `.repeat(11)}${letter}\u2026`,
    input,
  };
}

function assertAdversarialRoutineTitleResult(
  out: string,
  testCase: AdversarialRoutineTitleCase,
): void {
  expect(out.endsWith("\u2026")).toBe(true);
  expect(Array.from(out).length).toBeGreaterThan(0);
  expect(Array.from(out).length).toBeLessThanOrEqual(25);
  expect(out).toBe(testCase.expected);
  expect(() => encodeURIComponent(out)).not.toThrow();
}

function measureWarmedMedianMs<TInput, TResult>(
  inputs: readonly TInput[],
  run: (input: TInput) => TResult,
  assertResult: (result: TResult, input: TInput) => void,
): number {
  const durations: number[] = [];
  for (const input of inputs) {
    const start = performance.now();
    const result = run(input);
    const elapsedMs = performance.now() - start;
    assertResult(result, input);
    durations.push(elapsedMs);
  }
  durations.sort((a, b) => a - b);
  return (
    durations[Math.floor(durations.length / 2)] ?? Number.POSITIVE_INFINITY
  );
}

describe("quiet-trace-model", () => {
  it("returns state='none' for empty, nullish, or invalid timestamps", () => {
    expect(summarizeQuietPatrol(undefined)).toEqual({
      latestQuietAtIso: null,
      latestQuietAtMs: null,
      latestRoutineId: null,
      latestRoutineTitle: "",
      missingSourceCount: 0,
      quietRoutineCount: 0,
      state: "none",
    });

    expect(
      summarizeQuietPatrol([
        null,
        undefined,
        makeRoutine({ id: "rt-empty", last_quiet_run_at: "" }),
        makeRoutine({ id: "rt-bad", last_quiet_run_at: "not-a-date" }),
      ]),
    ).toMatchObject({
      latestQuietAtIso: null,
      quietRoutineCount: 0,
      state: "none",
    });
  });

  it("aggregates multiple routines safely, prefers enabled over paused, and counts valid quiet runs", () => {
    const summary = summarizeQuietPatrol([
      null,
      makeRoutine({
        enabled: false,
        id: "rt-paused-newer",
        last_quiet_run_at: "2026-12-20T11:55:00Z",
        name: "Paused Newer",
      }),
      makeRoutine({
        enabled: true,
        id: "rt-enabled-older",
        last_quiet_run_at: "2026-12-20T09:00:00Z",
        name: "Older Enabled",
      }),
      makeRoutine({
        enabled: true,
        id: "rt-enabled-latest",
        last_quiet_run_at: "2026-12-20T10:30:00Z",
        name: "  Daily   PR\nPatrol  ",
      }),
      makeRoutine({
        enabled: true,
        id: "rt-malformed",
        last_quiet_run_at: "invalid-iso",
        name: "Malformed",
      }),
    ]);

    expect(summary).toEqual({
      latestQuietAtIso: "2026-12-20T10:30:00Z",
      latestQuietAtMs: Date.parse("2026-12-20T10:30:00Z"),
      latestRoutineId: "rt-enabled-latest",
      latestRoutineTitle: "Daily PR Patrol",
      missingSourceCount: 0,
      quietRoutineCount: 3,
      state: "all_clear",
    });
  });

  it("falls back to historical paused routine and instruction first line when no enabled routine has quiet history", () => {
    const summary = summarizeQuietPatrol([
      makeRoutine({
        enabled: false,
        id: "rt-historical",
        instruction: "\n\n  Verify staging checksums\nSecond line details",
        last_quiet_run_at: "2026-12-19T16:15:00Z",
        name: "",
      }),
    ]);

    expect(summary.state).toBe("all_clear");
    expect(summary.latestRoutineId).toBe("rt-historical");
    expect(summary.latestRoutineTitle).toBe("Verify staging checksums");
    expect(summary.quietRoutineCount).toBe(1);
  });

  it("switches to state='source_warning' when any enabled routine has failed_missing_source", () => {
    const summary = summarizeQuietPatrol([
      makeRoutine({
        enabled: true,
        id: "rt-healthy",
        last_fire_status: "skipped_quiet",
        last_quiet_run_at: "2026-12-20T10:30:00Z",
        name: "Healthy Patrol",
      }),
      makeRoutine({
        enabled: true,
        id: "rt-broken",
        last_fire_status: "failed_missing_source",
        last_quiet_run_at: "2026-12-20T09:00:00Z",
        name: "Disconnected GitHub Watch",
      }),
    ]);

    expect(summary.state).toBe("source_warning");
    expect(summary.missingSourceCount).toBe(1);
    expect(summary.quietRoutineCount).toBe(2);
    expect(summary.latestRoutineId).toBe("rt-healthy");

    // Disabled routines with failed_missing_source do not trigger active warning.
    const pausedBroken = summarizeQuietPatrol([
      makeRoutine({
        enabled: true,
        id: "rt-ok",
        last_quiet_run_at: "2026-12-20T10:30:00Z",
      }),
      makeRoutine({
        enabled: false,
        id: "rt-paused-broken",
        last_fire_status: "failed_missing_source",
      }),
    ]);
    expect(pausedBroken.state).toBe("all_clear");
    expect(pausedBroken.missingSourceCount).toBe(0);
  });

  it("sanitizes 10,000-character adversarial input in O(n) linear time", () => {
    // Warm up V8 JIT with a distinct input so cold compilation does not flake
    // on 4-vCPU runners while per-input memoization cannot mask regressions.
    const warmup = buildAdversarialRoutineTitleCase("w", "z", 1200);
    assertAdversarialRoutineTitleResult(
      sanitizeRoutineTitle(warmup.input, 24),
      warmup,
    );

    const measuredCases = [
      buildAdversarialRoutineTitleCase("a", "b", 1201),
      buildAdversarialRoutineTitleCase("c", "d", 1202),
      buildAdversarialRoutineTitleCase("e", "f", 1203),
    ];
    const medianMs = measureWarmedMedianMs(
      measuredCases,
      (testCase) => sanitizeRoutineTitle(testCase.input, 24),
      assertAdversarialRoutineTitleResult,
    );

    // Median of 3 distinct validated runs filters a single GC/scheduler spike
    // while keeping a strict 50 ms ceiling against O(n^2) or ReDoS regressions.
    expect(medianMs).toBeLessThan(50);
  });

  it("truncates non-BMP emojis and strips lone surrogates without splitting UTF-16 pairs", () => {
    const emojiTitle =
      "\u{1F680}\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F} \u5de1\u68c0\u65e5\u62a5 \u{1F680}\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F}";

    for (const maxCp of [1, 2, 3, 4, 5, 8, 12]) {
      const out = sanitizeRoutineTitle(emojiTitle, maxCp);
      expect(() => encodeURIComponent(out)).not.toThrow();
      expect(out.endsWith("\u2026")).toBe(true);
      expect(Array.from(out).length).toBeLessThanOrEqual(maxCp + 1);
    }

    // Raw lone high and low surrogates in malformed payloads are stripped cleanly.
    const malformed = `OK\uD800Mid\uDC00End\u{1F680}`;
    const cleaned = sanitizeRoutineTitle(malformed, 24);
    expect(cleaned).toBe("OKMidEnd\u{1F680}");
    expect(() => encodeURIComponent(cleaned)).not.toThrow();
  });

  it("formats same-day quiet check times as HH:mm and cross-day times with tabular date", () => {
    const now = new Date(2026, 11, 20, 19, 0, 0);
    const sameDay = new Date(2026, 11, 20, 18, 30, 0).toISOString();
    const prevDay = new Date(2026, 11, 19, 18, 30, 0).toISOString();

    const sameDayFormatted = formatQuietCheckTime(
      sameDay,
      "en-US",
      now.getTime(),
    );
    expect(sameDayFormatted).toMatch(/^\d{2}:\d{2}$/u);

    const crossDayFormatted = formatQuietCheckTime(
      prevDay,
      "en-US",
      now.getTime(),
    );
    expect(crossDayFormatted).toContain("Dec");
    expect(formatQuietCheckTime("not-a-date", "en-US", now.getTime())).toBe("");
    expect(formatQuietCheckTime(null, "en-US", now.getTime())).toBe("");
  });
});
