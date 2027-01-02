import { describe, expect, it } from "vitest";

import { translate } from "./language";
import { channelName } from "./channel-name";

describe("channelName", () => {
  it("resolves known channel providers and preserves string fallback for unknown providers", () => {
    expect(channelName(translate, "wechat", "Fallback")).toBe("WeChat");
    expect(channelName(translate, "discord", "Discord")).toBe("Discord");
    expect(channelName(translate, "plugin.demo.chat", "Demo Chat")).toBe(
      "Demo Chat",
    );
  });

  it("never throws ToPrimitive or renders [object Object] on malformed provider or fallback values", () => {
    const malformedValues: readonly unknown[] = [
      { bad: 1 },
      { toString: null },
      Object.create(null),
      null,
      undefined,
      42,
      ["wechat"],
    ];

    for (const badProvider of malformedValues) {
      expect(() =>
        channelName(translate, badProvider as never, "Safe Fallback"),
      ).not.toThrow();
      expect(
        channelName(translate, badProvider as never, "Safe Fallback"),
      ).toBe("Safe Fallback");
      expect(
        channelName(translate, badProvider as never, badProvider as never),
      ).toBe("");
    }
  });
});
