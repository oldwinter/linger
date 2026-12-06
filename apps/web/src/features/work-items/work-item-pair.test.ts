import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { workItemPairContrast, workItemPairPath } from "./work-item-pair";

const login = {
  priority: "high",
  room: true,
  state: "in_progress",
  title: "Fix login",
};

describe("work item pair", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("builds a dashboard path for the two cards", () => {
    expect(workItemPairPath("tenant one", "left", "right")).toBe(
      "/t/tenant%20one/dashboard/side-by-side?left=left&right=right",
    );
  });

  it("names the structured differences and stays quiet when they match", () => {
    expect(
      workItemPairContrast(login, {
        priority: "low",
        room: false,
        state: "open",
        title: "Write the note",
      }),
    ).toBe(
      "Fix login is in progress; Write the note is open. Fix login is high priority; Write the note is low priority. Fix login has a room doing the work; Write the note does not.",
    );
    expect(
      workItemPairContrast(login, { ...login, title: "Fix login again" }),
    ).toBe("Same state, same priority, and the same kind of room.");
  });

  it("localizes side-by-side contrast copy in zh-CN", async () => {
    await setLanguage("zh-CN");
    expect(
      workItemPairContrast(login, { ...login, title: "Fix login again" }),
    ).toBe(zhCN.workItems.pairSameFacts);
    const diff = workItemPairContrast(login, {
      priority: "low",
      room: false,
      state: "open",
      title: "Write the note",
    });
    expect(diff).toContain(zhCN.workItems.pairStateInProgress);
    expect(diff).toContain(zhCN.workItems.pairPriorityLow);
    expect(diff).not.toContain("is in progress");
    expect(diff).not.toContain("has a room doing the work");
  });
});
