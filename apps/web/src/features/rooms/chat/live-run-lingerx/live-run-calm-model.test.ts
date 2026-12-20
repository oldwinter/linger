import { describe, expect, it } from "vitest";

import {
  deriveCalmRunProgress,
  deriveCalmRunTelemetry,
  resolveCalmStageNarrativeMessage,
  resolveLiveRunDisplayMode,
  sanitizeCalmRunText,
} from "./live-run-calm-model";
import { liveRunCalmMessages } from "./live-run-calm.messages";

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

describe("live-run-calm-model", () => {
  it("resolves display mode with explicit override, workspace context, and backward-compatible expert fallback", () => {
    expect(resolveLiveRunDisplayMode("simple", false)).toBe("simple");
    expect(resolveLiveRunDisplayMode("expert", true)).toBe("expert");
    expect(resolveLiveRunDisplayMode(undefined, true)).toBe("simple");
    expect(resolveLiveRunDisplayMode(undefined, false)).toBe("expert");
    expect(resolveLiveRunDisplayMode(undefined, undefined)).toBe("expert");
  });

  it("derives calm progress percentages and summaries across empty, partial, and complete plans", () => {
    expect(deriveCalmRunProgress([], "  Searching\t\n docs  ")).toEqual({
      activeStepSummary: "Searching docs",
      allDone: false,
      completed: 0,
      percent: 0,
      total: 0,
    });

    expect(
      deriveCalmRunProgress([
        { content: "Inspect repository", status: "completed" },
        { content: "Run focused tests", status: "in_progress" },
        { content: "Prepare summary", status: "pending" },
      ]),
    ).toEqual({
      activeStepSummary: "Run focused tests",
      allDone: false,
      completed: 1,
      percent: 33,
      total: 3,
    });

    expect(
      deriveCalmRunProgress([
        { content: "Step 1", status: "completed" },
        { content: "Step 2", status: "completed" },
      ]),
    ).toEqual({
      activeStepSummary: null,
      allDone: true,
      completed: 2,
      percent: 100,
      total: 2,
    });
  });

  it("derives telemetry summary cleanly and guards missing or non-finite values", () => {
    expect(deriveCalmRunTelemetry({ compacting: false })).toEqual({
      compacting: false,
      hasKvDegraded: false,
      hasTechnicalDetails: false,
      hasUsage: false,
      requestCount: 0,
      toolCount: 0,
      usageTokens: 0,
    });

    expect(
      deriveCalmRunTelemetry({
        compacting: true,
        latestUsage: {
          cumulative_usage: {
            cache_read: 40_000,
            cache_write: 1_000,
            input: 5_000,
            output: 2_000,
          },
          kv_degraded_reason: "kv_cache_evicted",
          last_usage: {
            cache_read: 18_000,
            cache_write: 500,
            input: 2_500,
            output: 1_000,
          },
          request_count: 3,
          tool_count: 2,
          tool_error_count: 0,
          tool_total_ms: 420,
          type: "usage.updated",
        },
        retryInfo: { attempt: 2, httpStatus: 429 },
      }),
    ).toEqual({
      compacting: true,
      hasKvDegraded: true,
      hasTechnicalDetails: true,
      hasUsage: true,
      requestCount: 3,
      retry: { attempt: 2, httpStatus: 429 },
      toolCount: 2,
      usageTokens: 22_000,
    });
  });

  it("maps each execution stage to its calm narrative message", () => {
    expect(resolveCalmStageNarrativeMessage(0)).toBe(
      liveRunCalmMessages.stageNarrativeQueued,
    );
    expect(resolveCalmStageNarrativeMessage(1)).toBe(
      liveRunCalmMessages.stageNarrativeThinking,
    );
    expect(resolveCalmStageNarrativeMessage(2)).toBe(
      liveRunCalmMessages.stageNarrativeTools,
    );
    expect(resolveCalmStageNarrativeMessage(3)).toBe(
      liveRunCalmMessages.stageNarrativeWriting,
    );
  });

  it("sanitizes 10,000-character adversarial input in O(n) linear time (< 20ms)", () => {
    const adversarial = `${"((( \u0000\u0007\r\n\t ".repeat(900)}${"[a".repeat(2000)}`;
    expect(adversarial.length).toBeGreaterThan(10_000);

    const start = performance.now();
    const out = sanitizeCalmRunText(adversarial, 80);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(20);
    expect(out.endsWith("\u2026")).toBe(true);
    expect(Array.from(out).length).toBeLessThanOrEqual(81);
    expect(hasControlChar(out)).toBe(false);
  });

  it("truncates non-BMP emoji strings without producing lone UTF-16 surrogates", () => {
    const emojiStream =
      "\u{1F680}\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F} Deploy \u{1F680}\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F} check";

    for (let limit = 1; limit <= 16; limit += 1) {
      const out = sanitizeCalmRunText(emojiStream, limit);
      expect(hasLoneSurrogate(out)).toBe(false);
      expect(() => encodeURIComponent(out)).not.toThrow();
    }

    // Also test lone surrogates and a surrogate pair straddling the 4096-unit cap.
    const withLoneSurrogates = `Alpha \uD83D Beta \uDE80 Gamma`;
    const cleaned = sanitizeCalmRunText(withLoneSurrogates, 40);
    expect(cleaned).toBe("Alpha Beta Gamma");
    expect(() => encodeURIComponent(cleaned)).not.toThrow();

    const boundaryStraddle = `${"a".repeat(4095)}\u{1F680}tail`;
    const boundaryCleaned = sanitizeCalmRunText(boundaryStraddle, 5000);
    expect(hasLoneSurrogate(boundaryCleaned)).toBe(false);
    expect(() => encodeURIComponent(boundaryCleaned)).not.toThrow();
    expect(boundaryCleaned.endsWith("\u2026")).toBe(true);
  });
});
