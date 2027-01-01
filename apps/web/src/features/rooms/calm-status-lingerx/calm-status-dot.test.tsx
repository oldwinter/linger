// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import calmStatusZhCnShard from "@/i18n/locales/lingerx/calm-status-lingerx.zh-CN.json";
import { loadZhCnCatalog } from "@/i18n/zh-cn-shards";

import { CalmStatusDot } from "./calm-status-dot";
import {
  resolveCalmStatusTokens,
  sanitizeCalmStatusLabel,
  type CalmStatusTone,
} from "./calm-status-model";

const ALL_TONES: readonly CalmStatusTone[] = [
  "running",
  "attention",
  "queued",
  "online",
  "idle",
  "success",
  "error",
];

describe("CalmStatusDot", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("maps all 7 semantic tones with Town tokens, static halo defaults, and zero pulse/ping classes", () => {
    const expectedCore: Record<CalmStatusTone, string> = {
      running: "bg-app-success",
      attention: "bg-app-warning",
      queued: "bg-app-info",
      online: "bg-app-success",
      idle: "bg-app-border-strong",
      success: "bg-app-success",
      error: "bg-app-danger",
    };

    const { container } = render(
      <div>
        {ALL_TONES.map((tone) => (
          <CalmStatusDot
            data-testid={`dot-${tone}`}
            key={tone}
            size={tone === "queued" ? "sm" : tone === "error" ? "md" : "xs"}
            tone={tone}
          />
        ))}
      </div>,
    );

    expect(
      container.querySelector(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toBeNull();

    for (const tone of ALL_TONES) {
      const dot = screen.getByTestId(`dot-${tone}`);
      const spec = resolveCalmStatusTokens(tone);
      expect(dot.tagName).toBe("SPAN");
      expect(dot).toHaveAttribute("data-calm-status", tone);
      expect(dot).toHaveAttribute("aria-hidden", "true");
      expect(dot).toHaveTextContent("");
      expect(dot).toHaveClass(expectedCore[tone]);
      if (spec.defaultHalo) {
        expect(dot).toHaveClass("ring-2");
      } else {
        expect(dot).not.toHaveClass("ring-2");
      }
    }

    expect(screen.getByTestId("dot-running")).toHaveClass("size-1.5");
    expect(screen.getByTestId("dot-queued")).toHaveClass("size-2");
    expect(screen.getByTestId("dot-error")).toHaveClass("size-2.5");
  });

  it("supports explicit halo override without introducing pulse animation", () => {
    render(
      <>
        <CalmStatusDot data-testid="no-halo" halo={false} tone="running" />
        <CalmStatusDot data-testid="with-halo" halo tone="attention" />
      </>,
    );
    expect(screen.getByTestId("no-halo")).not.toHaveClass("ring-2");
    expect(screen.getByTestId("with-halo")).toHaveClass("ring-2");
    expect(screen.getByTestId("with-halo").className).not.toContain(
      "animate-pulse",
    );
  });

  it("renders single empty span with role=img and aria-label when srLabel or announceDefaultLabel is provided", () => {
    render(
      <>
        <CalmStatusDot
          data-testid="custom-sr"
          srLabel={"  Build   active\n\tnow  "}
          tone="running"
        />
        <CalmStatusDot
          announceDefaultLabel
          data-testid="default-sr"
          tone="attention"
        />
      </>,
    );

    const custom = screen.getByTestId("custom-sr");
    expect(custom).toHaveAttribute("role", "img");
    expect(custom).toHaveAttribute("aria-label", "Build active now");
    expect(custom).not.toHaveAttribute("aria-hidden");
    expect(custom).toHaveTextContent("");

    const fallback = screen.getByTestId("default-sr");
    expect(fallback).toHaveAttribute("role", "img");
    expect(fallback).toHaveAttribute("aria-label", "Waiting for your input");
    expect(fallback).toHaveTextContent("");
  });

  it("loads the fork-owned calmStatusLingerx zh-CN shard for localized screen-reader labels", async () => {
    const catalog = await loadZhCnCatalog();
    expect(catalog.calmStatusLingerx).toEqual(
      calmStatusZhCnShard.calmStatusLingerx,
    );

    await setLanguage("zh-CN");
    render(
      <CalmStatusDot announceDefaultLabel data-testid="zh-sr" tone="running" />,
    );

    const dot = screen.getByTestId("zh-sr");
    expect(dot).toHaveAttribute("role", "img");
    expect(dot).toHaveAttribute(
      "aria-label",
      calmStatusZhCnShard.calmStatusLingerx.statusRunning,
    );
  });
});

interface AdversarialStatusLabelCase {
  readonly expected: string;
  readonly input: string;
}

function buildAdversarialStatusLabelCase(
  letter: string,
  leadingSpaces: number,
): AdversarialStatusLabelCase {
  const input = `${" ".repeat(leadingSpaces)}${`\u0007\u200B\t  ${letter}`.repeat(2000)}${" ".repeat(2000)}`;
  expect(input.length).toBeGreaterThanOrEqual(10_000);
  return {
    expected: `${`${letter} `.repeat(15)}${letter}\u2026`,
    input,
  };
}

function assertAdversarialStatusLabelResult(
  result: string,
  testCase: AdversarialStatusLabelCase,
): void {
  expect(result.endsWith("\u2026")).toBe(true);
  expect(Array.from(result).length).toBeLessThanOrEqual(33);
  expect(result).toBe(testCase.expected);
  expect(() => encodeURIComponent(result)).not.toThrow();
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

describe("sanitizeCalmStatusLabel", () => {
  it("handles 10,000-character adversarial input in strict O(n) linear time", () => {
    // Warm up V8 JIT with a distinct input so cold compilation does not flake
    // on 4-vCPU runners while per-input memoization cannot mask regressions.
    const warmup = buildAdversarialStatusLabelCase("w", 6000);
    assertAdversarialStatusLabelResult(
      sanitizeCalmStatusLabel(warmup.input, 32),
      warmup,
    );

    const measuredCases = [
      buildAdversarialStatusLabelCase("a", 6001),
      buildAdversarialStatusLabelCase("b", 6002),
      buildAdversarialStatusLabelCase("c", 6003),
    ];
    const medianMs = measureWarmedMedianMs(
      measuredCases,
      (testCase) => sanitizeCalmStatusLabel(testCase.input, 32),
      assertAdversarialStatusLabelResult,
    );

    // Median of 3 distinct validated runs filters a single GC/scheduler spike
    // while keeping a strict 50 ms ceiling against O(n^2) or ReDoS regressions.
    expect(medianMs).toBeLessThan(50);
  });

  it("truncates non-BMP emojis and mixed CJK strings without splitting UTF-16 surrogate pairs", () => {
    const emojiBurst = "\u{1F680}\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F}".repeat(20);
    const truncated3 = sanitizeCalmStatusLabel(emojiBurst, 3);
    const truncated5 = sanitizeCalmStatusLabel(emojiBurst, 5);

    expect(truncated3).toBe("\u{1F680}\u{1F4CC}\u{2705}\u2026");
    expect(truncated5).toBe(
      "\u{1F680}\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F}\u2026",
    );
    expect(() => encodeURIComponent(truncated3)).not.toThrow();
    expect(() => encodeURIComponent(truncated5)).not.toThrow();

    // Mixed CJK + non-BMP emoji + lone surrogate inputs must never produce lone surrogates
    const mixed =
      "\u5DE1\u68C0\u{1F680}\u4E2D\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F}\u5B8C\u6210";
    const mixedTruncated = sanitizeCalmStatusLabel(mixed, 4);
    expect(mixedTruncated).toBe("\u5DE1\u68C0\u{1F680}\u4E2D\u2026");
    expect(() => encodeURIComponent(mixedTruncated)).not.toThrow();

    const loneSurrogateInput = "ok\uD800x\uDFFFdone";
    const cleaned = sanitizeCalmStatusLabel(loneSurrogateInput, 20);
    expect(cleaned).toBe("okxdone");
    expect(() => encodeURIComponent(cleaned)).not.toThrow();
  });

  it("returns empty string for null, undefined, whitespace-only, or control-only inputs", () => {
    expect(sanitizeCalmStatusLabel(null)).toBe("");
    expect(sanitizeCalmStatusLabel(undefined)).toBe("");
    expect(sanitizeCalmStatusLabel("   \n\t\r\u200B\uFEFF  ")).toBe("");
    expect(sanitizeCalmStatusLabel("abc", 0)).toBe("");
  });
});
