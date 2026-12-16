import { describe, expect, it } from "vitest";

import {
  sanitizeEventRulesForSubmit,
  transitionEventRule,
} from "./routine-event-rules";

describe("event rules with malformed list members", () => {
  it("keeps valid filters and only allows me for GitHub PR opened", () => {
    const rule = {
      source: "github",
      event: "pr_opened",
      from: [null, {}, "me", "dev"],
    } as never;
    expect(transitionEventRule(rule, "github", "pr_merged").from).toEqual([
      "dev",
    ]);
    expect(transitionEventRule(rule, "github", "pr_opened").from).toEqual([
      "me",
      "dev",
    ]);
  });

  it("ignores invalid rows and preserves valid filters and unknown fields", () => {
    const rule = {
      source: "github",
      event: " pr_opened ",
      from: [null, " dev "],
      future: true,
    };
    expect(sanitizeEventRulesForSubmit([null, {}, 9, rule] as never)).toEqual([
      { ...rule, event: "pr_opened", from: ["dev"] },
    ]);
  });
});
