// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  buildRRuleFromVisual,
  defaultRRuleVisualState,
  validateRRuleClient,
} from "./routine-rrule";

describe("RRULE finite span", () => {
  it.each([
    "FREQ=HOURLY;INTERVAL=1000;COUNT=100000",
    "FREQ=HOURLY;INTERVAL=100;COUNT=30000",
    "COUNT=2563;INTERVAL=1000;FREQ=HOURLY",
    "FREQ=DAILY;INTERVAL=1000;COUNT=107",
    "FREQ=WEEKLY;INTERVAL=1000;COUNT=16",
    "FREQ=MONTHLY;INTERVAL=12;COUNT=293",
  ])("rejects %s", (rule) => {
    expect(validateRRuleClient(rule)).not.toBeNull();
  });

  it.each([
    "FREQ=HOURLY;INTERVAL=1000;COUNT=2562",
    "FREQ=HOURLY;COUNT=100000",
    "FREQ=DAILY;COUNT=100000",
    "FREQ=WEEKLY;INTERVAL=1000;COUNT=15",
    "FREQ=MONTHLY;INTERVAL=12;COUNT=292",
    "FREQ=HOURLY;INTERVAL=1000",
  ])("accepts %s", (rule) => {
    expect(validateRRuleClient(rule)).toBeNull();
  });

  it("checks yearly visual schedules after conversion to months", () => {
    const rule = buildRRuleFromVisual({
      ...defaultRRuleVisualState(),
      freq: "YEARLY",
      interval: 1,
      endMode: "count",
      count: 293,
    });
    expect(validateRRuleClient(rule)).not.toBeNull();
  });
});
