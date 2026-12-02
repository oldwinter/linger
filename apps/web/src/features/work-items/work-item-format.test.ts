import { describe, expect, it } from "vitest";

import { formatWorkItemDate } from "./work-item-format";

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
});
