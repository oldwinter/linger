import { describe, expect, it } from "vitest";

import {
  EVERYONE_ZH_KEYWORD,
  findEveryoneMentionMatches,
  findEveryoneMentionMatchesInPlainText,
  hasEveryoneMentionToken,
  matchesEveryonePickerQuery,
} from "./everyone-mention";

describe("everyone-mention detector", () => {
  const zhAll = `@${EVERYONE_ZH_KEYWORD}`;

  it("matches valid @everyone and Chinese all-members mentions", () => {
    expect(findEveryoneMentionMatches("@everyone please check")).toEqual([
      { start: 0, end: 9, token: "@everyone" },
    ]);
    expect(hasEveryoneMentionToken("Hi @EVERYONE!")).toBe(true);
    expect(hasEveryoneMentionToken("Done. @EveryOne.")).toBe(true);
    expect(hasEveryoneMentionToken("(@everyone)")).toBe(true);
    expect(hasEveryoneMentionToken("\u8bf7@everyone\u786e\u8ba4")).toBe(true);
    expect(hasEveryoneMentionToken(`${zhAll} please review`)).toBe(true);
    expect(
      hasEveryoneMentionToken(`\u9ebb\u70e6${zhAll}\u770b\u4e00\u4e0b`),
    ).toBe(true);
    expect(hasEveryoneMentionToken(`${zhAll}PR ready`)).toBe(true);
    expect(hasEveryoneMentionToken("> @everyone take a look")).toBe(true);
  });

  it("ignores emails, domains, urls, handles, and code blocks", () => {
    const ignored = [
      "Contact foo@everyone.com",
      "Reach alice@everyone today",
      "Visit @everyone.com",
      "Ping @everyone-ops",
      "Ping @everyone2",
      "Ping @everyone_bot",
      "https://example.com/@everyone",
      "@@everyone",
      `foo${zhAll}.com`,
      "Inline `@everyone` code",
      "Nested `` `@everyone` `` code",
      "```md\n@everyone\n```",
      `~~~\n${zhAll}\n~~~`,
      "> ```\n> @everyone\n> ```",
      "Hello everyone in the room",
    ];
    for (const sample of ignored) {
      expect(hasEveryoneMentionToken(sample), sample).toBe(false);
    }
  });

  it("finds live mentions outside code blocks in mixed messages", () => {
    expect(
      findEveryoneMentionMatches("```\n@everyone\n```\nNow @everyone look"),
    ).toEqual([{ start: 22, end: 31, token: "@everyone" }]);
    expect(
      findEveryoneMentionMatchesInPlainText(
        `Ping @everyone and ${zhAll} please`,
      ).map((m) => m.token),
    ).toEqual(["@everyone", zhAll]);
  });

  it("matches English and Chinese picker queries for @everyone", () => {
    expect(matchesEveryonePickerQuery("")).toBe(true);
    expect(matchesEveryonePickerQuery("ev")).toBe(true);
    expect(matchesEveryonePickerQuery("EVERYONE")).toBe(true);
    expect(matchesEveryonePickerQuery("all")).toBe(true);
    expect(matchesEveryonePickerQuery(EVERYONE_ZH_KEYWORD)).toBe(true);
    expect(matchesEveryonePickerQuery("\u5168\u4f53")).toBe(true);
    expect(matchesEveryonePickerQuery("\u5168\u90e8")).toBe(true);
    expect(matchesEveryonePickerQuery("alpha")).toBe(false);
  });
});
