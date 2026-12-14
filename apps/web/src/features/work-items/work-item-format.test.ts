import { describe, expect, it } from "vitest";

import {
  formatWorkItemCommentTime,
  formatWorkItemDate,
} from "./work-item-format";

describe("formatWorkItemDate", () => {
  it("formats in the viewer's local timezone by default instead of hardcoded UTC", () => {
    const iso = "2026-12-01T16:34:00Z";
    const expectedLocal = new Intl.DateTimeFormat("en-US", {
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(new Date(iso));

    expect(formatWorkItemDate(iso, "en-US")).toBe(expectedLocal);
  });

  it("supports explicit timezones across UTC midnight boundaries", () => {
    const iso = "2026-12-01T16:34:00Z";

    expect(formatWorkItemDate(iso, "en-US", "Asia/Shanghai")).toBe(
      "Dec 2, 2026",
    );
    expect(formatWorkItemDate(iso, "en-US", "UTC")).toBe("Dec 1, 2026");
  });

  it("falls back safely instead of throwing RangeError on missing or malformed timestamps (#1332)", () => {
    expect(formatWorkItemDate("", "en-US")).toBe("—");
    expect(formatWorkItemDate("   ", "en-US")).toBe("—");
    expect(formatWorkItemDate("not-a-timestamp", "en-US")).toBe("—");
    expect(formatWorkItemDate("2026-99-99T99:99:99Z", "en-US")).toBe("—");
    expect(formatWorkItemDate(null, "en-US")).toBe("—");
    expect(formatWorkItemDate(undefined, "en-US")).toBe("—");

    expect(formatWorkItemCommentTime("", "en-US")).toBe("—");
    expect(formatWorkItemCommentTime("invalid-date", "en-US")).toBe("—");
    expect(formatWorkItemCommentTime(null, "en-US")).toBe("—");
    expect(formatWorkItemCommentTime(undefined, "en-US")).toBe("—");
    expect(formatWorkItemCommentTime("2026-12-01T16:34:00Z", "en-US")).not.toBe(
      "—",
    );
  });
});
