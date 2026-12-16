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
  hasGitHubAutoProvisionScope,
  hasRedactedEventRules,
  normalizeExternalResultsTarget,
  sanitizeEventRulesForSubmit,
  sanitizeWebhookDisplayName,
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

  it("enforces the minimum 10-minute spacing rule including midnight wrap and strict RFC3339 UNTIL", () => {
    expect(validateRRuleClient("FREQ=HOURLY;BYMINUTE=0,5")).toMatch(
      /10 minutes/i,
    );
    expect(validateRRuleClient("FREQ=HOURLY;BYMINUTE=55,2")).toMatch(
      /10 minutes/i,
    );
    // Cross-midnight 23:55 -> 00:00 (5 min) must be caught on DAILY/WEEKLY/MONTHLY.
    expect(validateRRuleClient("FREQ=DAILY;BYHOUR=0,23;BYMINUTE=0,55")).toMatch(
      /10 minutes/i,
    );
    expect(
      validateRRuleClient("FREQ=WEEKLY;BYDAY=MO,TU;BYHOUR=0,23;BYMINUTE=0,55"),
    ).toMatch(/10 minutes/i);
    expect(
      validateRRuleClient(
        "FREQ=MONTHLY;BYMONTHDAY=-1,1;BYHOUR=0,23;BYMINUTE=0,55",
      ),
    ).toMatch(/10 minutes/i);
    // Valid sparse rules must NOT be falsely rejected.
    expect(
      validateRRuleClient("FREQ=HOURLY;BYHOUR=9;BYMINUTE=0,55"),
    ).toBeNull();
    expect(
      validateRRuleClient("FREQ=DAILY;INTERVAL=2;BYHOUR=0,23;BYMINUTE=0,55"),
    ).toBeNull();
    expect(
      validateRRuleClient(
        "FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=0,23;BYMINUTE=0,55",
      ),
    ).toBeNull();
    expect(
      validateRRuleClient("FREQ=DAILY;BYHOUR=0,23;BYMINUTE=0,55;COUNT=1"),
    ).toBeNull();
    expect(validateRRuleClient("FREQ=HOURLY;BYMINUTE=0,15,30,45")).toBeNull();
    expect(
      validateRRuleClient("FREQ=DAILY;COUNT=3;UNTIL=20270101"),
    ).not.toBeNull();
    expect(validateRRuleClient("FREQ=SECONDLY")).not.toBeNull();
    // Strict RFC 3339 UNTIL validation rejects malformed suffixes and missing offsets.
    expect(
      validateRRuleClient("FREQ=DAILY;UNTIL=2026-12-31TNOTATIME"),
    ).not.toBeNull();
    expect(
      validateRRuleClient("FREQ=DAILY;UNTIL=2026-12-31T12:00:00"),
    ).not.toBeNull();
    expect(
      validateRRuleClient("FREQ=DAILY;UNTIL=2026-02-30T12:00:00Z"),
    ).not.toBeNull();
    expect(
      validateRRuleClient("FREQ=DAILY;UNTIL=2026-12-31T23:59:59Z"),
    ).toBeNull();
    expect(
      validateRRuleClient("FREQ=DAILY;UNTIL=2026-12-31T23:59:59+08:00"),
    ).toBeNull();
  });

  it("preserves omitted BYHOUR/BYMINUTE and exact UNTIL UTC vs local date semantics without fabricating 09:00", () => {
    const omittedTime = parseRRuleToVisual("FREQ=DAILY;COUNT=3");
    expect(omittedTime.losslesslyVisualizable).toBe(true);
    expect(omittedTime.visual.hasExplicitTime).toBe(false);
    expect(buildRRuleFromVisual({ ...omittedTime.visual, count: 5 })).toBe(
      "FREQ=DAILY;COUNT=5",
    );
    expect(describeRRuleExpression("FREQ=DAILY;COUNT=3")).toBeNull();

    const omittedHourlyMin = parseRRuleToVisual("FREQ=HOURLY");
    expect(omittedHourlyMin.losslesslyVisualizable).toBe(true);
    expect(omittedHourlyMin.visual.hasExplicitTime).toBe(false);
    expect(
      buildRRuleFromVisual({ ...omittedHourlyMin.visual, interval: 2 }),
    ).toBe("FREQ=HOURLY;INTERVAL=2");

    // Partial BYHOUR without BYMINUTE stays in Raw RRULE mode.
    expect(
      parseRRuleToVisual("FREQ=DAILY;BYHOUR=9").losslesslyVisualizable,
    ).toBe(false);

    // Local date-only UNTIL vs UTC Z UNTIL keep distinct semantics.
    const localUntil = parseRRuleToVisual(
      "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20271231",
    );
    expect(localUntil.losslesslyVisualizable).toBe(true);
    expect(localUntil.visual.untilFormat).toBe("date_only");
    expect(buildRRuleFromVisual(localUntil.visual)).toBe(
      "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20271231",
    );

    const utcUntil = parseRRuleToVisual(
      "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20271231T235959Z",
    );
    expect(utcUntil.losslesslyVisualizable).toBe(true);
    expect(utcUntil.visual.untilFormat).toBe("utc_end_of_day");
    expect(buildRRuleFromVisual(utcUntil.visual)).toBe(
      "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20271231T235959Z",
    );

    // Arbitrary UTC timestamp or floating datetime stays Raw RRULE.
    expect(
      parseRRuleToVisual(
        "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20271231T120000Z",
      ).losslesslyVisualizable,
    ).toBe(false);
    expect(
      parseRRuleToVisual("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20271231T235959")
        .losslesslyVisualizable,
    ).toBe(false);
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
  it("prunes incompatible scopes across source transitions while preserving unknown CLI keys", () => {
    const original = {
      source: "slack" as const,
      event: "reaction",
      in: ["ops-alerts"],
      subject: "ts-123",
      on: "mine" as const,
      contains: "urgent",
      custom_future_flag: "keep-me",
    };
    const switchedToGithub = transitionEventRule(original, "github");
    expect(switchedToGithub.source).toBe("github");
    expect(switchedToGithub.in).toBeUndefined();
    expect(switchedToGithub.subject).toBeUndefined();
    expect(switchedToGithub.on).toBeUndefined();
    expect(switchedToGithub.contains).toBe("urgent");
    expect(
      (switchedToGithub as Record<string, unknown>).custom_future_flag,
    ).toBe("keep-me");

    // Same-source event transition keeps compatible repo scope but prunes from=me.
    const ghPrOpened = {
      source: "github" as const,
      event: "pr_opened",
      in: ["oldwinter/linger"],
      from: ["me", "alice"],
    };
    const ghPrMerged = transitionEventRule(ghPrOpened, "github", "pr_merged");
    expect(ghPrMerged.in).toEqual(["oldwinter/linger"]);
    expect(ghPrMerged.from).toEqual(["alice"]);
  });

  it("detects [REDACTED] case-insensitively, guards webhook names, and validates GitHub auto-provision scopes", () => {
    expect(
      hasRedactedEventRules([
        { source: "slack", event: "message", contains: "[REDACTED]" },
      ]),
    ).toBe(true);
    expect(
      hasRedactedEventRules([
        {
          source: "github",
          event: "comment",
          custom_nested: { secret: "prefix [ReDaCtEd] suffix" },
        } as never,
      ]),
    ).toBe(true);
    expect(
      validateEventRulesClient([
        { source: "slack", event: "message", contains: "[REDACTED]" },
      ]),
    ).not.toBeNull();

    // Webhook display name guard rejects secrets and ingest paths.
    expect(sanitizeWebhookDisplayName("Deploy Hook")).toBe("Deploy Hook");
    expect(sanitizeWebhookDisplayName("wh_0123456789abcdef")).toBeNull();
    expect(sanitizeWebhookDisplayName("/webhooks/secret-hook")).toBeNull();
    expect(sanitizeWebhookDisplayName("/hooks/v1/wh_abc12345678")).toBeNull();
    expect(sanitizeWebhookDisplayName("ghp_1234567890abcdef")).toBeNull();
    expect(sanitizeWebhookDisplayName("Bearer supersecrettoken123")).toBeNull();

    // GitHub OAuth auto-webhook eligibility requires owner/repo scope.
    expect(
      hasGitHubAutoProvisionScope({
        source: "github",
        event: "workflow_finished",
      }),
    ).toBe(false);
    expect(
      hasGitHubAutoProvisionScope({
        source: "github",
        event: "workflow_finished",
        in: ["oldwinter/linger"],
      }),
    ).toBe(true);
    expect(
      hasGitHubAutoProvisionScope({
        source: "github",
        event: "pr_opened",
        subject: "oldwinter/linger#42",
      }),
    ).toBe(true);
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
