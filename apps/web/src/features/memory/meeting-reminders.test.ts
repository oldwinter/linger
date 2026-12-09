import { describe, expect, it, onTestFinished } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  defaultReminderLocalValue,
  formatReminderWhen,
  meetingReminderLabel,
  meetingTodoTexts,
  reminderInstruction,
  reminderName,
} from "./meeting-reminders";

describe("meeting reminders", () => {
  it("reads to-dos and drops an empty action list", () => {
    expect(
      meetingTodoTexts(
        "## Action Items\n\n- Send the notes\n- None observed.\n\nCall the client.",
      ),
    ).toEqual(["Send the notes", "Call the client."]);
    expect(meetingTodoTexts("## Action Items\n\nNone observed.\n")).toEqual([]);
  });

  it("defaults the reminder to 09:00 tomorrow and keeps the name within 120 characters", () => {
    expect(defaultReminderLocalValue(new Date(2026, 10, 14, 22, 5))).toBe(
      "2026-11-15T09:00",
    );
    expect(reminderName(`  ${"a".repeat(130)}  `)).toHaveLength(120);
    expect(reminderInstruction("Meeting Nov 14, 09:05", "Send the notes")).toBe(
      "From Meeting Nov 14, 09:05, remind me:\n\nSend the notes",
    );
  });

  it("localizes reminder labels, timestamps, and instructions in zh-CN", async () => {
    await setLanguage("zh-CN");
    onTestFinished(() => resetLanguageForTest());
    const label = meetingReminderLabel({
      path: "Meetings/2026/11/14/Meeting 09-05-00",
      title: "Fallback",
    });
    expect(label).not.toContain("Meeting ");
    expect(formatReminderWhen("2026-11-15T09:00", "zh-CN")).toContain("09:00");
    expect(formatReminderWhen("2026-11-15T09:00", "zh-CN")).not.toContain(
      "Nov",
    );
    expect(reminderInstruction(label, "Send the notes")).toBe(
      zhCN.memorySubpages.reminderInstructionTemplate
        .replace("{meeting}", label)
        .replace("{text}", "Send the notes"),
    );
  });
});
