import { afterEach, describe, expect, it } from "vitest";

import type { TeamHubProactiveRuleBook } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  newestShadowDivergence,
  reviewResultCopy,
  shadowDivergenceLine,
  shadowRuleIds,
} from "./shadow-rule-review";

const book = {
  version: 2,
  rules: [
    {
      id: "pr_0000000000000000000000000000000a",
      text: "Client replies",
      status: "active",
      pinned: false,
      source: "learned",
      created_at: "2026-11-01T08:00:00Z",
      promoted_at: "2026-11-01T08:00:00Z",
      guideline_version: 2,
      mandate: "none",
    },
    {
      id: "pr_0000000000000000000000000000000b",
      text: "Vendor invoices",
      status: "shadow",
      pinned: false,
      source: "learned",
      created_at: "2026-11-02T08:00:00Z",
      promoted_at: null,
      guideline_version: 2,
      mandate: "none",
    },
    {
      id: "pr_0000000000000000000000000000000c",
      text: "Travel receipts",
      status: "shadow",
      pinned: false,
      source: "learned",
      created_at: "2026-11-03T08:00:00Z",
      promoted_at: null,
      guideline_version: 2,
      mandate: "none",
    },
  ],
  clues: [],
  divergences: [
    {
      id: "psd_0000000000000000000000000000000b",
      rule_id: "pr_0000000000000000000000000000000b",
      guideline_version: 2,
      matter: "AWS invoice",
      shadow_action: "track",
      taken_action: "notify",
      created_at: "2026-11-04T08:00:00Z",
    },
    {
      id: "psd_0000000000000000000000000000000a",
      rule_id: "pr_0000000000000000000000000000000b",
      guideline_version: 2,
      matter: "Older invoice",
      shadow_action: "silent",
      taken_action: "notify",
      created_at: "2026-11-01T08:00:00Z",
    },
  ],
  mandates: [],
} as TeamHubProactiveRuleBook;

describe("shadow rule review", () => {
  afterEach(() => {
    resetLanguageForTest();
  });
  it("walks shadow rules in book order and keeps the newest difference", () => {
    expect(shadowRuleIds(book)).toEqual([
      "pr_0000000000000000000000000000000b",
      "pr_0000000000000000000000000000000c",
    ]);
    const newest = newestShadowDivergence(
      book,
      "pr_0000000000000000000000000000000b",
    );
    expect(newest?.matter).toBe("AWS invoice");
    expect(shadowDivergenceLine(newest!)).toBe(
      "AWS invoice: would follow up later, Another Me chose to tell now",
    );
    expect(
      newestShadowDivergence(book, "pr_0000000000000000000000000000000c"),
    ).toBeUndefined();
  });

  it("says what was promoted and what stays in shadow", () => {
    expect(reviewResultCopy(1, 1)).toBe(
      "You promoted 1 rule. 1 stays in shadow.",
    );
    expect(reviewResultCopy(2, 0)).toBe(
      "You promoted 2 rules. None stay in shadow.",
    );
    expect(reviewResultCopy(0, 2)).toBe("You left 2 rules in shadow.");
  });

  it("localizes divergence lines and review summaries in zh-CN", async () => {
    await setLanguage("zh-CN");
    const newest = newestShadowDivergence(
      book,
      "pr_0000000000000000000000000000000b",
    )!;
    expect(shadowDivergenceLine(newest)).toBe(
      zhCN.myRules.divergenceLine
        .replace("{matter}", "AWS invoice")
        .replace("{shadow}", zhCN.myRules.actionTrack)
        .replace("{taken}", zhCN.myRules.actionNotify),
    );
    expect(reviewResultCopy(2, 0)).toBe(
      `${zhCN.myRules.promotedSummary.other.replace("{count}", "2")} ${zhCN.myRules.reviewNoneStayInShadow}`,
    );
    expect(reviewResultCopy(0, 2)).toBe(
      zhCN.myRules.reviewLeftAllInShadow.other.replace("{count}", "2"),
    );
  });

  it("handles missing rule-book arrays and unknown action enums safely", () => {
    const malformed = {} as unknown as TeamHubProactiveRuleBook;
    expect(shadowRuleIds(malformed)).toEqual([]);
    expect(newestShadowDivergence(malformed, "rule_1")).toBeUndefined();

    expect(
      shadowDivergenceLine({
        id: "psd_unknown",
        rule_id: "rule_1",
        guideline_version: 2,
        matter: "Billing notice",
        shadow_action: "future_action" as "notify",
        taken_action: "toString" as "track",
        created_at: "2026-11-04T08:00:00Z",
      }),
    ).toBe("Billing notice: would future_action, Another Me chose to toString");

    expect(
      shadowDivergenceLine({
        id: "psd_empty",
        rule_id: "rule_1",
        guideline_version: 2,
        matter: "Blank notice",
        shadow_action: undefined as unknown as "notify",
        taken_action: null as unknown as "track",
        created_at: "2026-11-04T08:00:00Z",
      }),
    ).toBe("Blank notice");
  });

  it("maps leaning-style action aliases cleanly in English and zh-CN without emitting unknown", async () => {
    const aliasDivergence = {
      id: "psd_alias",
      rule_id: "rule_1",
      guideline_version: 2,
      matter: "Weekly digest",
      shadow_action: "stay_silent" as "silent",
      taken_action: "remind_directly" as "notify",
      created_at: "2026-11-04T08:00:00Z",
    };
    expect(shadowDivergenceLine(aliasDivergence)).toBe(
      "Weekly digest: would stay silent, Another Me chose to tell now",
    );

    await setLanguage("zh-CN");
    const zhLine = shadowDivergenceLine(aliasDivergence);
    expect(zhLine).toContain(zhCN.myRules.actionSilent);
    expect(zhLine).toContain(zhCN.myRules.actionNotify);
    expect(zhLine).not.toContain(zhCN.myRules.actionUnknown);
  });
});
