import { afterEach, describe, expect, it } from "vitest";

import type { TeamHubProactiveRuleBook } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { nextTimeChange, ruleFromBook } from "./rule-next";

describe("nextTimeChange", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("says what Another Me did and what the rule will do next", () => {
    expect(
      nextTimeChange({
        matter: "AWS invoice",
        shadow_action: "track",
        taken_action: "notify",
      }),
    ).toBe(
      "On AWS invoice, Another Me chose to tell you now. From the next time this rule decides, it will follow up later.",
    );
  });

  it("localizes the next-time change copy in zh-CN", async () => {
    await setLanguage("zh-CN");
    expect(
      nextTimeChange({
        matter: "AWS invoice",
        shadow_action: "track",
        taken_action: "notify",
      }),
    ).toBe(
      zhCN.myRules.ruleNextChangeLine
        .replace("{matter}", "AWS invoice")
        .replace("{taken}", zhCN.myRules.actionNotifyYou)
        .replace("{shadow}", zhCN.myRules.actionTrack),
    );
  });

  it("handles missing rules arrays and unknown action enums safely", () => {
    expect(
      ruleFromBook({} as unknown as TeamHubProactiveRuleBook, "rule_1"),
    ).toBeUndefined();
    expect(
      nextTimeChange({
        matter: "Budget alert",
        shadow_action: "future_action" as "notify",
        taken_action: "constructor" as "track",
      }),
    ).toBe(
      "On Budget alert, Another Me chose to constructor. From the next time this rule decides, it will future_action.",
    );
  });
});
