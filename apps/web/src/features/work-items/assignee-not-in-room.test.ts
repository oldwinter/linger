import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  assigneesMissingFromRoom,
  assigneesMissingFromRoomText,
} from "./assignee-not-in-room";

describe("assignee not in the room", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  const jenny = { id: "jenny", name: "Jenny" };
  const codex = { id: "codex", name: "Codex" };
  const alex = { id: "alex", name: "Alex" };

  it("names assignees who are not members", () => {
    expect(
      assigneesMissingFromRoom([jenny, codex, codex], new Set(["jenny"])).map(
        (actor) => actor.name,
      ),
    ).toEqual(["Codex"]);
    expect(assigneesMissingFromRoomText(["Codex"])).toBe(
      "Codex is assigned and is not in the room doing this work.",
    );
    expect(assigneesMissingFromRoomText(["Codex", "Alex"])).toBe(
      "Codex and Alex are assigned and are not in the room doing this work.",
    );
    expect(
      assigneesMissingFromRoom([jenny, codex, alex], new Set(["jenny"])).map(
        (actor) => actor.id,
      ),
    ).toEqual(["codex", "alex"]);
  });

  it("stays quiet when every assignee is in the room", () => {
    expect(assigneesMissingFromRoom([jenny], new Set(["jenny"]))).toEqual([]);
    expect(assigneesMissingFromRoomText([])).toBeUndefined();
  });

  it("localizes missing-assignee sentences in zh-CN", async () => {
    await setLanguage("zh-CN");
    expect(assigneesMissingFromRoomText(["Codex"])).toBe(
      zhCN.workItems.assigneeMissingFromRoomSingle.replace("{name}", "Codex"),
    );
    expect(assigneesMissingFromRoomText(["Codex", "Alex"])).toBe(
      zhCN.workItems.assigneeMissingFromRoomMultiple.replace(
        "{names}",
        zhCN.workItems.assigneeListTwo
          .replace("{first}", "Codex")
          .replace("{second}", "Alex"),
      ),
    );
  });
});
