import { describe, expect, it } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { updateFailureMessage } from "./work-item-failure";

describe("updateFailureMessage", () => {
  it.each(["WORK_ITEM_CONFLICT", "HTTP_409"])(
    "localizes %s without showing the server message",
    async (code) => {
      const error = new TeamHubError({
        code,
        message: "Work Item state conflicts with the request",
        status: 409,
      });
      expect(updateFailureMessage(error)).toBe(
        "The work item has changed. Refresh and try again.",
      );
      await setLanguage("zh-CN");
      expect(updateFailureMessage(error)).toBe(
        zhCN.workItemFailure.stateChanged,
      );
    },
  );

  it("keeps actionable details from other conflicts", () => {
    const error = new TeamHubError({
      code: "CONFLICT",
      message: "This Actor cannot be assigned right now.",
      status: 409,
    });
    expect(updateFailureMessage(error)).toBe(error.message);
  });
});
