import { describe, expect, it } from "vitest";

import { formatPlanDate } from "./day-planner-date";

describe("formatPlanDate", () => {
  it.each(["America/Los_Angeles", "Asia/Shanghai"])(
    "keeps the saved calendar day in %s",
    (timeZone) => {
      const utcMidnight = new Date("2099-10-15T00:00:00Z");
      const naiveLocalDate = new Intl.DateTimeFormat("en-US", {
        dateStyle: "medium",
        timeZone,
      }).format(utcMidnight);
      expect(naiveLocalDate).toBe(
        timeZone === "America/Los_Angeles" ? "Oct 14, 2099" : "Oct 15, 2099",
      );
      expect(formatPlanDate("2099-10-15", "en-US")).toBe("Oct 15, 2099");
      expect(formatPlanDate("2099-10-15", "zh-CN")).toBe(
        "2099\u5e7410\u670815\u65e5",
      );
    },
  );
});
