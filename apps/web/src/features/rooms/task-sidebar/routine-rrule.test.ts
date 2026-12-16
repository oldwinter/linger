// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import { routineP2Messages } from "./routine-p2.messages";

import {
  buildRRuleFromVisual,
  defaultRRuleVisualState,
  describeRRuleExpression,
  detectRRulePreset,
  parseRRuleToVisual,
  RRULE_PRESET_EXPRESSIONS,
  validateRRuleClient,
} from "./routine-rrule";
import { formatEventRuleChip } from "./routine-cadence";
import {
  hasGitHubAutoProvisionScope,
  hasRedactedEventRules,
  isValidGitHubRepoScope,
  normalizeExternalResultsTarget,
  sanitizeEventRulesForSubmit,
  sanitizeExternalTargetDisplay,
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
    // Valid sparse unbounded rules must NOT be falsely rejected.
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
    // F05: Finite COUNT / UNTIL windows depend on TeamHub's authoritative anchor,
    // timezone, remaining fire count, and UNTIL horizon — never misreject locally.
    expect(
      validateRRuleClient("FREQ=DAILY;BYHOUR=9;BYMINUTE=0,5;COUNT=2"),
    ).toBeNull();
    expect(
      validateRRuleClient(
        "FREQ=DAILY;BYHOUR=9;BYMINUTE=0,5;UNTIL=20261216T090400Z",
      ),
    ).toBeNull();
    expect(
      validateRRuleClient(
        "FREQ=DAILY;BYHOUR=0,23;BYMINUTE=0,55;UNTIL=20261216T235000Z",
      ),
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

  it("detects [REDACTED] and [redacted-path] case-insensitively, guards all webhook secret families, and separates filter vs auto-provision GitHub repo rules", () => {
    // F01: Both TeamHub placeholders ([REDACTED] and [redacted-path]), mixed case, embedded, nested.
    for (const marker of [
      "[REDACTED]",
      "[redacted]",
      "[redacted-path]",
      "[Redacted-Path]",
      "check [redacted-path]/build.log output",
      "prefix [ReDaCtEd] suffix",
    ]) {
      expect(
        hasRedactedEventRules([
          { source: "slack", event: "message", contains: marker },
          { source: "github", event: "pr_opened", in: ["org/repo"] },
        ]),
      ).toBe(true);
      expect(
        validateEventRulesClient([
          { source: "slack", event: "message", contains: marker },
          { source: "github", event: "pr_opened", in: ["org/repo"] },
        ]),
      ).not.toBeNull();
    }
    expect(
      hasRedactedEventRules([
        {
          source: "github",
          event: "comment",
          custom_nested: { path: "log at [Redacted-Path]/out.txt" },
        } as never,
      ]),
    ).toBe(true);

    // F03: Aligned synthetic webhook display name guard across all backend secret families.
    expect(sanitizeWebhookDisplayName("Deploy Hook")).toBe("Deploy Hook");
    expect(sanitizeWebhookDisplayName("Basic Alerts")).toBe("Basic Alerts");
    for (const sensitive of [
      "Bearer-prod-token-12345",
      "bearer-short",
      "Bearer supersecrettoken123",
      "xapp-1-a0123456789-0123456789abcdef",
      "XApp-2-A0987654321-AbCdEf0123456789",
      "th_pat_abcdef1234567890",
      "th_agent_0123456789abcdef",
      "wh_0123456789abcdef",
      "/webhooks/secret-hook",
      "/hooks/v1/wh_abc12345678",
      "whsec_abcdef123456",
      "ghp_1234567890abcdef",
      "deploy_ghp_1234567890abcdef",
      "ci_gho_abcdef1234",
      "prod_AKIAIOSFODNN7EXAMPLE",
      "prod_ASIAIOSFODNN7EXAMPLE",
      "deploy_ASIAIOSFODNN7EXAMPLE_hook",
      "Basic dXNlcjpwYXNz",
      "AIzaSyDummySyntheticKey1234567890abc",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig123456",
    ]) {
      expect(sanitizeWebhookDisplayName(sensitive)).toBeNull();
    }

    // F10: GitHub filter contract accepts dot-prefixed repos like `org/.github`
    // while stricter auto-provision predicate treats `org/.github` as manual setup.
    expect(
      validateEventRulesClient([
        { source: "github", event: "pr_opened", in: ["org/.github"] },
        { source: "slack", event: "message", in: ["ops"] },
      ]),
    ).toBeNull();
    expect(
      validateEventRulesClient([
        { source: "github", event: "pr_opened", in: ["just-a-repo"] },
      ]),
    ).not.toBeNull();
    expect(
      hasGitHubAutoProvisionScope({
        source: "github",
        event: "pr_opened",
        in: ["org/.github"],
      }),
    ).toBe(false);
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

  it("F13 parity: normalizes external_channel and linear_issue targets, optional scoped #, per-segment secret prefixes, and final canonical <=256 limit", () => {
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
    // Optional scoped hash normalized identically to TeamHub external_delivery.go:272-284.
    expect(
      normalizeExternalResultsTarget(
        "external_channel",
        "channel:team:#general",
      ),
    ).toEqual({
      canonical: "channel:team:general",
      display: "team:general",
    });
    expect(
      normalizeExternalResultsTarget("external_channel", "team:#general"),
    ).toEqual({
      canonical: "channel:team:general",
      display: "team:general",
    });
    // Long Linear key and long ordinary scoped channel stay valid.
    expect(
      normalizeExternalResultsTarget("linear_issue", "linear:ENG-123456789"),
    ).toEqual({
      canonical: "linear:ENG-123456789",
      display: "ENG-123456789",
    });
    const longScope = `W${"a".repeat(100)}`;
    const longChan = `C${"b".repeat(100)}`;
    expect(
      normalizeExternalResultsTarget(
        "external_channel",
        `channel:${longScope}:${longChan}`,
      ),
    ).toEqual({
      canonical: `channel:${longScope}:${longChan}`,
      display: `${longScope}:${longChan}`,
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
    // R3-07: Strip optional `linear:` provider prefix strictly once so a scope named
    // `linear` round-trips losslessly while prefixed Linear URLs continue normalizing.
    expect(
      normalizeExternalResultsTarget("linear_issue", "linear:linear:ENG-123"),
    ).toEqual({
      canonical: "linear:linear:ENG-123",
      display: "linear:ENG-123",
    });
    expect(
      sanitizeExternalTargetDisplay("linear:linear:ENG-123", "linear_issue"),
    ).toBe("linear:ENG-123");
    expect(
      normalizeExternalResultsTarget(
        "linear_issue",
        "linear:https://linear.app/acme/issue/eng-42/fix-bug",
      ),
    ).toEqual({
      canonical: "linear:ENG-42",
      display: "ENG-42",
    });
    // R3-08: Webhook-name rules are decoupled from delivery identifiers, so
    // hyphenated `bearer-updates` channel names and `BEARER-123456789` Linear keys pass.
    expect(
      normalizeExternalResultsTarget(
        "external_channel",
        "channel:team:bearer-updates",
      ),
    ).toEqual({
      canonical: "channel:team:bearer-updates",
      display: "team:bearer-updates",
    });
    expect(
      sanitizeExternalTargetDisplay(
        "channel:team:bearer-updates",
        "external_channel",
      ),
    ).toBe("team:bearer-updates");
    expect(
      normalizeExternalResultsTarget("linear_issue", "linear:BEARER-123456789"),
    ).toEqual({
      canonical: "linear:BEARER-123456789",
      display: "BEARER-123456789",
    });
    expect(
      sanitizeExternalTargetDisplay("linear:BEARER-123456789", "linear_issue"),
    ).toBe("BEARER-123456789");
    // Per-segment secret prefix restrictions reject `bearer_` in scope or channel.
    expect(
      normalizeExternalResultsTarget(
        "external_channel",
        "channel:bearer_example:C123",
      ),
    ).toBeNull();
    expect(
      normalizeExternalResultsTarget(
        "linear_issue",
        "linear:bearer_example:ENG-123",
      ),
    ).toBeNull();
    expect(
      normalizeExternalResultsTarget(
        "external_channel",
        "channel:team:xapp-1-a0123456789-0123456789abc",
      ),
    ).toBeNull();
    expect(
      normalizeExternalResultsTarget(
        "external_channel",
        "channel:team:th_pat_abcdef1234567890",
      ),
    ).toBeNull();
    // 250-char unprefixed scoped body expands to 258 chars with "channel:" -> must reject (>256).
    const unprefixedTooLong = `${"a".repeat(124)}:${"b".repeat(125)}`;
    expect(unprefixedTooLong.length).toBe(250);
    expect(
      normalizeExternalResultsTarget("external_channel", unprefixedTooLong),
    ).toBeNull();
    // 248-char unprefixed scoped body expands to exactly 256 chars -> must pass.
    const unprefixedExact = `${"a".repeat(123)}:${"b".repeat(124)}`;
    expect(`channel:${unprefixedExact}`.length).toBe(256);
    expect(
      normalizeExternalResultsTarget("external_channel", unprefixedExact),
    ).toEqual({
      canonical: `channel:${unprefixedExact}`,
      display: unprefixedExact,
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

  it("[R3-06 & R4-05] airgap webhook retry guidance in EN and zh-CN requires saving rule changes online or manual setup in Connectors -> Inbound Webhooks", async () => {
    const enHint = translate(routineP2Messages.webhookProvisionAirgapHint, {
      providers: "GitHub",
    });
    expect(enHint).toContain("GitHub");
    expect(enHint).toMatch(/save a change to applicable event listener rules/i);
    expect(enHint).toMatch(/configure a webhook manually/i);
    expect(enHint).toContain("Connectors \u2192 Inbound Webhooks");
    expect(enHint).not.toMatch(/\bin settings\b/i);
    expect(enHint).not.toMatch(/save again once online/i);

    await setLanguage("zh-CN");
    const zhHint = translate(routineP2Messages.webhookProvisionAirgapHint, {
      providers: "GitHub",
    });
    expect(zhHint).toContain("GitHub");
    expect(zhHint).toContain(
      "\u5bf9\u9002\u7528\u7684\u4e8b\u4ef6\u76d1\u542c\u89c4\u5219\u4fdd\u5b58\u53d8\u66f4",
    );
    expect(zhHint).toContain("\u624b\u52a8\u914d\u7f6e Webhook");
    expect(zhHint).toContain("\u8fde\u63a5\u5668 \u2192 \u5165\u7ad9 Webhook");
    expect(zhHint).not.toContain("\u524d\u5f80\u8bbe\u7f6e");
    expect(zhHint).not.toContain("\u91cd\u65b0\u4fdd\u5b58\u91cd\u8bd5");
  });

  it("[R4-06] keeps hyphenated Bearer- rejection active for OAuth eligibility and rule chips while allowing external delivery identifiers", () => {
    // 1. GitHub auto-provisioning excludes `bearer-tools/alerts` to match TeamHub webhook/filter.go + oauth_provision.go.
    expect(isValidGitHubRepoScope("bearer-tools/alerts")).toBe(false);
    expect(
      hasGitHubAutoProvisionScope({
        source: "github",
        event: "pr_opened",
        in: ["bearer-tools/alerts"],
      }),
    ).toBe(false);
    expect(
      hasGitHubAutoProvisionScope({
        source: "github",
        event: "comment",
        subject: "bearer-tools/alerts#pr:42",
      }),
    ).toBe(false);
    expect(isValidGitHubRepoScope("oldwinter/linger")).toBe(true);

    // 2. Hyphenated Bearer-shaped rule subject is redacted in rule summary chips.
    const chip = formatEventRuleChip({
      source: "github",
      event: "comment",
      subject: "bearer-synthetic-token-12345",
    });
    expect(chip).toBe("github.comment subject=\u2022\u2022\u2022");
    expect(chip).not.toContain("bearer-synthetic");

    // 3. External delivery target validation still permits valid hyphenated delivery identifiers.
    expect(
      normalizeExternalResultsTarget(
        "external_channel",
        "channel:team:bearer-updates",
      ),
    ).toEqual({
      canonical: "channel:team:bearer-updates",
      display: "team:bearer-updates",
    });
    expect(
      normalizeExternalResultsTarget("linear_issue", "linear:BEARER-123456789"),
    ).toEqual({
      canonical: "linear:BEARER-123456789",
      display: "BEARER-123456789",
    });
  });
});
