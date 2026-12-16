// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import {
  buildRRuleFromVisual,
  defaultRRuleVisualState,
  describeRRuleExpression,
  detectRRulePreset,
  parseRRuleToVisual,
  RRULE_PRESET_EXPRESSIONS,
  validateRRuleClient,
} from "./routine-rrule";
import {
  normalizeExternalResultsTarget,
  sanitizeEventRulesForSubmit,
  transitionEventRule,
  validateEventRulesClient,
} from "./routine-event-rules";

describe("RFC 5545 RRULE visual codec & validator", () => {
  afterEach(() => resetLanguageForTest());

  it("round-trips every novice preset losslessly and detects active preset", () => {
    for (const [presetId, expr] of Object.entries(RRULE_PRESET_EXPRESSIONS)) {
      const parsed = parseRRuleToVisual(expr);
      expect(parsed.losslesslyVisualizable).toBe(true);
      expect(buildRRuleFromVisual(parsed.visual)).toBe(expr);
      expect(detectRRulePreset(expr)).toBe(presetId);
      expect(validateRRuleClient(expr)).toBeNull();
    }
  });

  it("maps Yearly visual cadence onto TeamHub-valid FREQ=MONTHLY;INTERVAL=12*N", () => {
    const built = buildRRuleFromVisual({
      ...defaultRRuleVisualState(),
      freq: "YEARLY",
      interval: 2,
      monthlyMode: "day_of_month",
      monthDay: 15,
      time: "10:30",
      endMode: "count",
      count: 5,
    });
    expect(built).toBe(
      "FREQ=MONTHLY;INTERVAL=24;BYMONTHDAY=15;BYHOUR=10;BYMINUTE=30;COUNT=5",
    );
    expect(validateRRuleClient(built)).toBeNull();

    const parsed = parseRRuleToVisual(built);
    expect(parsed.losslesslyVisualizable).toBe(true);
    expect(parsed.visual.freq).toBe("YEARLY");
    expect(parsed.visual.interval).toBe(2);
    expect(parsed.visual.endMode).toBe("count");
    expect(parsed.visual.count).toBe(5);
  });

  it("marks complex CLI RRULEs as non-visualizable so they stay preserved verbatim", () => {
    const complex =
      "FREQ=WEEKLY;WKST=SU;BYDAY=MO,WE,FR;BYHOUR=9,17;BYMINUTE=0,30";
    const parsed = parseRRuleToVisual(complex);
    expect(parsed.losslesslyVisualizable).toBe(false);
    expect(validateRRuleClient(complex)).toBeNull();
    expect(describeRRuleExpression(complex)).toBeNull();
  });

  it("enforces the minimum 10-minute spacing rule and rejects invalid clauses", () => {
    expect(validateRRuleClient("FREQ=HOURLY;BYMINUTE=0,5")).toMatch(
      /10 minutes/i,
    );
    expect(validateRRuleClient("FREQ=HOURLY;BYMINUTE=55,2")).toMatch(
      /10 minutes/i,
    );
    expect(validateRRuleClient("FREQ=HOURLY;BYMINUTE=0,15,30,45")).toBeNull();
    expect(
      validateRRuleClient("FREQ=DAILY;COUNT=3;UNTIL=20270101"),
    ).not.toBeNull();
    expect(validateRRuleClient("FREQ=SECONDLY")).not.toBeNull();
  });

  it("renders human-readable RRULE summaries in both English and zh-CN", async () => {
    expect(
      describeRRuleExpression(RRULE_PRESET_EXPRESSIONS.first_monday),
    ).toContain("1st Monday of every month");
    expect(
      describeRRuleExpression(
        "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=18;BYMINUTE=0;UNTIL=20271231T235959Z",
      ),
    ).toContain("until 2027-12-31");

    await setLanguage("zh-CN");
    expect(
      describeRRuleExpression(RRULE_PRESET_EXPRESSIONS.last_day_of_month),
    ).toContain("\u6700\u540e\u4e00\u5929");
  });
});

describe("Event listener rule codec & cross-channel target normalizer", () => {
  it("prunes incompatible filters on source transition while preserving unknown CLI keys", () => {
    const original = {
      source: "slack" as const,
      event: "reaction",
      in: ["ops-alerts"],
      on: "mine" as const,
      contains: "urgent",
      custom_future_flag: "keep-me",
    };
    const switched = transitionEventRule(original, "webhook", "call");
    expect(switched.source).toBe("webhook");
    expect(switched.event).toBe("call");
    expect(switched.in).toBeUndefined();
    expect(switched.on).toBeUndefined();
    expect(switched.contains).toBe("urgent");
    expect((switched as Record<string, unknown>).custom_future_flag).toBe(
      "keep-me",
    );
  });

  it("sanitizes rules without losing unknown keys and rejects [redacted] submissions", () => {
    const cleaned = sanitizeEventRulesForSubmit([
      {
        source: "linear",
        event: "issue_moved",
        in: [" ENG ", "ENG"],
        label: " urgent ",
        extra_field: 42,
      } as never,
    ]);
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]!.in).toEqual(["ENG"]);
    expect(cleaned[0]!.label).toBe("urgent");
    expect((cleaned[0] as Record<string, unknown>).extra_field).toBe(42);
    expect(validateEventRulesClient(cleaned)).toBeNull();

    expect(
      validateEventRulesClient([
        { source: "webhook", event: "call", webhook_id: "[redacted]" },
      ]),
    ).not.toBeNull();
  });

  it("normalizes external_channel and linear_issue targets and rejects credentials", () => {
    expect(
      normalizeExternalResultsTarget("external_channel", "C0123456"),
    ).toEqual({
      canonical: "channel:C0123456",
      display: "C0123456",
    });
    expect(
      normalizeExternalResultsTarget("external_channel", "channel:T1:C9"),
    ).toEqual({
      canonical: "channel:T1:C9",
      display: "T1:C9",
    });
    expect(
      normalizeExternalResultsTarget(
        "linear_issue",
        "https://linear.app/acme/issue/eng-42/fix-bug",
      ),
    ).toEqual({
      canonical: "linear:ENG-42",
      display: "ENG-42",
    });
    expect(
      normalizeExternalResultsTarget("external_channel", "wh_secret_12345"),
    ).toBeNull();
    expect(
      normalizeExternalResultsTarget("external_channel", "https://evil.test/x"),
    ).toBeNull();
    expect(
      normalizeExternalResultsTarget("linear_issue", "not-an-issue"),
    ).toBeNull();
  });
});
