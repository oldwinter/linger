import { describe, expect, it } from "vitest";
import {
  formatRfc3339InTimeZone,
  parseRelativeDurationSeconds,
  resolveRelativeRfc3339,
  validateIanaTimeZone,
} from "./relative-time.js";

describe("relative-time helpers", () => {
  it("parses valid single and compound durations", () => {
    expect(parseRelativeDurationSeconds("30m", "--in")).toBe(1800);
    expect(parseRelativeDurationSeconds("2h", "--in")).toBe(7200);
    expect(parseRelativeDurationSeconds("1h30m", "--in")).toBe(5400);
    expect(parseRelativeDurationSeconds("2d", "--in")).toBe(172_800);
    expect(parseRelativeDurationSeconds("1d2h30m", "--for")).toBe(95_400);
    expect(parseRelativeDurationSeconds("2w", "--for")).toBe(1_209_600);
    expect(parseRelativeDurationSeconds("60s", "--in")).toBe(60);
    expect(parseRelativeDurationSeconds(" 1H15M ", "--in")).toBe(4500);
  });

  it("rejects malformed, out-of-range, and duplicate-unit durations", () => {
    for (const bad of [
      "",
      "0m",
      "30s",
      "abc",
      "1h1h",
      "400d",
      "-10m",
      "1.5h",
    ]) {
      expect(() => parseRelativeDurationSeconds(bad, "--in")).toThrow();
    }
  });

  it("validates IANA timezones", () => {
    expect(validateIanaTimeZone("UTC", "--timezone")).toBe("UTC");
    expect(validateIanaTimeZone("Asia/Shanghai", "--timezone")).toBe(
      "Asia/Shanghai",
    );
    expect(validateIanaTimeZone("America/New_York", "--timezone")).toBe(
      "America/New_York",
    );
    expect(() =>
      validateIanaTimeZone("Not/A_Real_Zone", "--timezone"),
    ).toThrow();
    expect(() => validateIanaTimeZone("   ", "--timezone")).toThrow();
  });

  it("formats RFC 3339 timestamps with explicit timezone offsets", () => {
    const fixed = new Date("2026-10-22T06:00:00Z");
    expect(formatRfc3339InTimeZone(fixed, "UTC")).toBe("2026-10-22T06:00:00Z");
    expect(formatRfc3339InTimeZone(fixed, "Asia/Shanghai")).toBe(
      "2026-10-22T14:00:00+08:00",
    );
    expect(formatRfc3339InTimeZone(fixed, "America/New_York")).toBe(
      "2026-10-22T02:00:00-04:00",
    );
    expect(formatRfc3339InTimeZone(fixed, "Asia/Kolkata")).toBe(
      "2026-10-22T11:30:00+05:30",
    );
  });

  it("resolves relative durations against an injected clock", () => {
    const now = new Date("2026-10-22T06:00:00Z");
    expect(resolveRelativeRfc3339("1h30m", "--in", "Asia/Shanghai", now)).toBe(
      "2026-10-22T15:30:00+08:00",
    );
    expect(resolveRelativeRfc3339("2d", "--for", "UTC", now)).toBe(
      "2026-10-24T06:00:00Z",
    );
    // Without an explicit timezone, produces a valid RFC 3339 timestamp with offset.
    const localResolved = resolveRelativeRfc3339("30m", "--in", undefined, now);
    expect(localResolved).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/u,
    );
    expect(Date.parse(localResolved)).toBe(now.getTime() + 30 * 60 * 1000);
  });
});
