import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { setLanguage } from "@/i18n/language";
import {
  highRiskSendBlockMessage,
  highRiskSendErrorMessage,
  useHighRiskSendNotice,
} from "./high-risk-send-notice";
import { computerCopy } from "./target-computer/computer-copy";

describe("high-risk send notice", () => {
  afterEach(async () => {
    await act(() => setLanguage("en"));
  });

  it("clears the notice when the room scope changes", () => {
    const { result, rerender } = renderHook(
      ({ scopeKey }) => useHighRiskSendNotice(scopeKey),
      { initialProps: { scopeKey: "room-one" } },
    );
    act(() => result.current.setMessage("Keep this draft"));
    expect(result.current.message).toBe("Keep this draft");

    rerender({ scopeKey: "room-two" });
    expect(result.current.message).toBeNull();
  });

  it("uses the computer dictionary for both languages", async () => {
    const en = computerCopy("en");
    const zh = computerCopy("zh-CN");
    expect(highRiskSendBlockMessage(true, "comp_a", "comp_b", "en")).toBe(
      en.highRiskTargetChanged,
    );
    expect(highRiskSendBlockMessage(true, "comp_a", "comp_b", "zh-CN")).toBe(
      zh.highRiskTargetChanged,
    );
    expect(highRiskSendErrorMessage(undefined, "en")).toBe(
      en.highRiskSendError,
    );
    expect(highRiskSendErrorMessage(undefined, "zh-CN")).toBe(
      zh.highRiskSendError,
    );
    await act(() => setLanguage("zh-CN"));
  });
});
