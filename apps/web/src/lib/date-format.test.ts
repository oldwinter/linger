import { describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n/language";
import {
  APP_LOCALE,
  dateTimeFormat,
  dayKey,
  formatAdaptiveTimestamp,
  formatDateTime,
  formatShortTime,
  formatUpdatedAt,
  parseValidTimestamp,
} from "./date-format";

describe("date-format", () => {
  it("keys days at local midnight", () => {
    expect(dayKey(new Date(2026, 9, 20, 23, 59, 59))).toBe("2026-10-20");
    expect(dayKey(new Date(2026, 9, 21))).toBe("2026-10-21");
  });

  it("formats string input with the default medium date and short time", () => {
    expect(
      formatDateTime("2026-10-21T08:05:00Z", {
        dateStyle: "medium",
        timeZone: "UTC",
      }),
    ).toBe("Oct 21, 2026");
    expect(formatDateTime("2026-10-21T08:05:00Z")).toMatch(/Oct 21, 2026/);
  });

  it("resolves to the app locale", () => {
    expect(APP_LOCALE).toBe("en-US");
    expect(dateTimeFormat().resolvedOptions().locale).toBe("en-US");
  });

  it("caches default date-time and short-time formatters per locale", () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    let calls = 0;
    const DateTimeFormatSpy = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function MockDateTimeFormat(
        locales?: Intl.LocalesArgument,
        options?: Intl.DateTimeFormatOptions,
      ) {
        calls += 1;
        return new OriginalDateTimeFormat(locales, options);
      });
    try {
      const timestampMs = Date.parse("2026-10-21T08:05:00Z");
      const firstFull = formatDateTime(timestampMs, undefined, "en-GB");
      const secondFull = formatDateTime(
        timestampMs + 60_000,
        undefined,
        "en-GB",
      );
      expect(firstFull).toBeTruthy();
      expect(secondFull).not.toBe(firstFull);

      const firstShort = formatShortTime(timestampMs, "en-GB");
      const secondShort = formatShortTime(timestampMs + 60_000, "en-GB");
      expect(firstShort).toBeTruthy();
      expect(secondShort).not.toBe(firstShort);
      expect(calls).toBe(2);
    } finally {
      DateTimeFormatSpy.mockRestore();
    }
  });

  it("says when something changed: relative within a week (past or future), then a date", () => {
    const now = new Date(2026, 10, 7, 12).getTime();
    expect(formatUpdatedAt(now - 30_000, now)).toBe("just now");
    expect(formatUpdatedAt(now + 30_000, now)).toBe("just now");
    expect(formatUpdatedAt(now - 2 * 3_600_000, now)).toBe("2 hours ago");
    expect(formatUpdatedAt(now + 2 * 3_600_000, now)).toBe("in 2 hours");
    expect(formatUpdatedAt(now - 86_400_000, now)).toBe("yesterday");
    expect(formatUpdatedAt(now + 86_400_000, now)).toBe("tomorrow");
    expect(formatUpdatedAt(new Date(2026, 9, 21, 9), now)).toBe("Oct 21");
    expect(formatUpdatedAt(new Date(2026, 10, 21, 9), now)).toBe("Nov 21");
    expect(formatUpdatedAt(new Date(2025, 9, 21, 9), now)).toBe("Oct 21, 2025");
    expect(formatUpdatedAt(new Date(2027, 10, 21, 9), now)).toBe(
      "Nov 21, 2027",
    );
    expect(formatUpdatedAt("not a date", now)).toBe("—");

    const zhTranslation = {
      catalog: undefined,
      language: "zh-CN" as const,
      t: translate,
    };
    expect(formatUpdatedAt(now - 2 * 3_600_000, now, zhTranslation)).toBe(
      "2\u5c0f\u65f6\u524d",
    );
    expect(formatUpdatedAt(now + 7 * 3_600_000, now, zhTranslation)).toBe(
      "7\u5c0f\u65f6\u540e",
    );
  });

  it("returns empty string instead of throwing RangeError on empty or invalid dates (#1433)", () => {
    expect(formatDateTime("")).toBe("");
    expect(formatDateTime("not-a-date")).toBe("");
    expect(formatDateTime(Number.NaN)).toBe("");
    expect(formatDateTime(null)).toBe("");
    expect(formatDateTime(undefined)).toBe("");
    expect(formatDateTime(new Date("invalid"))).toBe("");

    expect(formatShortTime("")).toBe("");
    expect(formatShortTime("not-a-date")).toBe("");
    expect(formatShortTime(Number.NaN)).toBe("");
    expect(formatShortTime(null)).toBe("");
    expect(formatShortTime(undefined)).toBe("");
    expect(formatShortTime(new Date("invalid"))).toBe("");
  });

  it("returns em dash instead of epoch-0 1970 on null, undefined, or empty updated_at (#1406)", () => {
    const now = new Date(2026, 10, 7, 12).getTime();
    const zhTranslation = {
      catalog: undefined,
      language: "zh-CN" as const,
      t: translate,
    };

    for (const invalid of [null, undefined, "", "   ", Number.NaN]) {
      const enResult = formatUpdatedAt(invalid, now);
      const zhResult = formatUpdatedAt(invalid, now, zhTranslation);
      expect(enResult).toBe("—");
      expect(zhResult).toBe("—");
      expect(enResult).not.toContain("1970");
      expect(zhResult).not.toContain("1970");
    }
  });

  it("formats same-day, prior-day, and prior-year timestamps adaptively in en-US and zh-CN (#2171)", () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const spy = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function MockDateTimeFormat(locales, options) {
        return new OriginalDateTimeFormat(locales, {
          timeZone: "Asia/Shanghai",
          ...options,
        });
      });

    try {
      const now = Date.parse("2026-12-26T08:30:00.000Z");
      const sameDay = "2026-12-26T06:15:09.000Z"; // 14:15:09 CST
      const priorDay = "2026-12-20T06:15:09.000Z"; // Dec 20 14:15:09 CST
      const priorYear = "2025-11-15T06:15:09.000Z"; // Nov 15, 2025 14:15:09 CST
      const midnightCrossDay = "2026-12-20T16:05:09.000Z"; // Dec 21 00:05:09 CST

      // Minute precision (default)
      expect(formatAdaptiveTimestamp(sameDay, { locale: "en-US", now })).toBe(
        "2:15 PM",
      );
      expect(formatAdaptiveTimestamp(priorDay, { locale: "en-US", now })).toBe(
        "Dec 20, 02:15 PM",
      );
      expect(formatAdaptiveTimestamp(priorYear, { locale: "en-US", now })).toBe(
        "Nov 15, 2025, 02:15 PM",
      );

      expect(formatAdaptiveTimestamp(sameDay, { locale: "zh-CN", now })).toBe(
        "14:15",
      );
      expect(formatAdaptiveTimestamp(priorDay, { locale: "zh-CN", now })).toBe(
        "12\u670820\u65e5 14:15",
      );
      expect(formatAdaptiveTimestamp(priorYear, { locale: "zh-CN", now })).toBe(
        "2025\u5e7411\u670815\u65e5 14:15",
      );

      // Second precision (24h clock, h23 midnight 00:xx:xx)
      expect(
        formatAdaptiveTimestamp(sameDay, {
          locale: "en-US",
          now,
          seconds: true,
        }),
      ).toBe("14:15:09");
      expect(
        formatAdaptiveTimestamp(priorDay, {
          locale: "en-US",
          now,
          seconds: true,
        }),
      ).toBe("Dec 20, 14:15:09");
      expect(
        formatAdaptiveTimestamp(priorYear, {
          locale: "en-US",
          now,
          seconds: true,
        }),
      ).toBe("Nov 15, 2025, 14:15:09");
      expect(
        formatAdaptiveTimestamp(midnightCrossDay, {
          locale: "en-US",
          now,
          seconds: true,
        }),
      ).toBe("Dec 21, 00:05:09");

      expect(
        formatAdaptiveTimestamp(sameDay, {
          locale: "zh-CN",
          now,
          seconds: true,
        }),
      ).toBe("14:15:09");
      expect(
        formatAdaptiveTimestamp(priorDay, {
          locale: "zh-CN",
          now,
          seconds: true,
        }),
      ).toBe("12\u670820\u65e5 14:15:09");
      expect(
        formatAdaptiveTimestamp(priorYear, {
          locale: "zh-CN",
          now,
          seconds: true,
        }),
      ).toBe("2025\u5e7411\u670815\u65e5 14:15:09");
      expect(
        formatAdaptiveTimestamp(midnightCrossDay, {
          locale: "zh-CN",
          now,
          seconds: true,
        }),
      ).toBe("12\u670821\u65e5 00:05:09");
    } finally {
      spy.mockRestore();
    }
  });

  it("fails closed on null, empty, non-positive numeric, bare numeric strings, and rolled-over ISO dates (#2171)", () => {
    const now = Date.parse("2026-12-26T08:30:00.000Z");
    const invalidInputs = [
      null,
      undefined,
      "",
      "   ",
      "0",
      "-1",
      0,
      -1000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "not-a-date",
      "2026-02-30T01:02:03Z",
      "2026-04-31T12:00:00Z",
      new Date("invalid"),
    ] as const;

    for (const input of invalidInputs) {
      expect(parseValidTimestamp(input)).toBeNull();
      expect(formatAdaptiveTimestamp(input, { locale: "en-US", now })).toBe("");
      expect(
        formatAdaptiveTimestamp(input, {
          locale: "zh-CN",
          now,
          seconds: true,
        }),
      ).toBe("");
    }

    // formatDateTime also rejects bare "0" and impossible ISO dates
    expect(formatDateTime("0")).toBe("");
    expect(formatDateTime("2026-02-30T01:02:03Z")).toBe("");
  });

  it("never throws TypeError on objects with broken primitive coercion like { toString: null } (#3688)", () => {
    const now = Date.parse("2026-12-26T08:30:00.000Z");
    const brokenInputs: unknown[] = [
      { toString: null },
      { valueOf: null, toString: null },
      Object.create(null),
      {},
      [1],
      Symbol("bad"),
    ];

    for (const input of brokenInputs) {
      expect(() => parseValidTimestamp(input as never)).not.toThrow();
      expect(parseValidTimestamp(input as never)).toBeNull();
      expect(formatDateTime(input as never)).toBe("");
      expect(formatShortTime(input as never)).toBe("");
      expect(formatAdaptiveTimestamp(input as never, { now })).toBe("");
      expect(formatUpdatedAt(input as never, now)).toBe("—");
      expect(dayKey(input as never)).toBe("");
    }
  });
});
