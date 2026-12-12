import { describe, expect, it } from "vitest";
import zh from "@/i18n/locales/zh-CN.json";
import { layoutMessages } from "./living-ui.messages";
import { readLayoutIntent } from "./intent";

describe("offline layout intent", () => {
  it.each([
    zh.livingUI.prompt,
    String(layoutMessages.prompt.source),
    "Only display hostnames when names collide",
    "Show me two versions, hide machine names except for duplicates",
    "\u9ed8\u8ba4\u9690\u85cf\u673a\u5668\u540d，\u91cd\u540d\u518d\u663e\u793a，\u7ed9\u6211\u4e24\u4e2a\u7248\u672c",
  ])("opens an uncommitted comparison for %s", (text) => {
    expect(readLayoutIntent(text)).toEqual({ kind: "preview" });
  });
  it.each([
    ["Don’t group matching names", "A"],
    ["Do not group by host", "A"],
    ["Keep inline labels for duplicates", "A"],
    ["I prefer A", "A"],
    ["I prefer B", "B"],
    ["\u4e0d\u8981\u6309\u7535\u8111\u5206\u7ec4", "A"],
    ["\u4e0d\u8981\u7528 B", "A"],
    ["Please group by device", "B"],
    ["Use the second variant", "B"],
    ["\u91cd\u540d\u7684 Agent \u6309\u7535\u8111\u5206\u7ec4", "B"],
    ["\u6211\u60f3\u8981 B \u7248", "B"],
  ] as const)("selects a preview for %s", (text, variant) => {
    expect(readLayoutIntent(text)).toEqual({ kind: "preview", variant });
  });
  it.each([
    ["\u6309\u4f4f Option \u65f6\u5168\u663e\u793a", true],
    ["\u6309\u4f4f Alt \u65f6\u663e\u793a\u6240\u6709\u7535\u8111\u540d", true],
    ["\u6309\u4f4f Option \u4e0d\u8981\u5168\u663e\u793a", false],
    ["\u4e0d\u8981\u6309\u4f4f Alt \u663e\u793a\u5168\u90e8", false],
    ["Show all computer names when holding Option", true],
    ["Hold Alt to reveal all", true],
    ["Don't enable Alt", false],
    ["Turn off Option", false],
    ["Do not show all hosts on Alt", false],
  ] as const)("distinguishes modifier polarity for %s", (text, reveal) => {
    expect(readLayoutIntent(text)).toEqual({ kind: "preview", reveal });
  });
  it("combines orthogonal operations in the same preview", () => {
    expect(readLayoutIntent("Label duplicates, hold Alt to show all")).toEqual({
      kind: "preview",
      variant: "A",
      reveal: true,
    });
    expect(
      readLayoutIntent(
        "\u540c\u540d\u7684\u4eba\u6309\u8bbe\u5907\u5206\u7ec4，\u6309\u4f4f Alt \u663e\u793a\u5168\u90e8",
      ),
    ).toEqual({ kind: "preview", variant: "B", reveal: true });
  });
  it.each([
    "Undo the last change",
    "\u64a4\u9500\u521a\u521a\u7684\u4fee\u6539",
    "Please undo",
  ])("recognizes local undo for %s", (text) => {
    expect(readLayoutIntent(text)).toEqual({ kind: "undo" });
  });
  it.each([
    "",
    "A or B?",
    "Choose A, choose B",
    "Undo, choose A",
    "\u5206\u7ec4\u8fd8\u662f\u6807\u7b7e",
    "\u522b\u7ed9\u6211\u4e24\u7248",
    "\u6309\u4f4f Shift \u65f6\u5168\u663e\u793a",
    "\u6309\u4f4fOption\u663e\u793a\u5168\u90e8，\u6309\u4f4fOption\u4e0d\u8981\u663e\u793a\u5168\u90e8",
    "\u7ed9\u6211\u4e24\u7248，\u7ed9Nova\u53d1\u6d88\u606f",
    "Group by color",
    "Hold Alt to delete all chats",
    "Use Shift to reveal all machines",
    "Group by computer and delete all chats",
    "Keep A forever",
    "Hold Alt to reveal all, send a message",
    "Switch to B and send a message",
    "<script>alert(1)</script>",
    "Enable Ctrl to show all",
    "Delete the agents",
    "Please publish layout B",
    "b".repeat(321),
  ])("does not change a preview on %s", (text) => {
    expect(["unsupported", "ambiguous"]).toContain(readLayoutIntent(text).kind);
  });
});
