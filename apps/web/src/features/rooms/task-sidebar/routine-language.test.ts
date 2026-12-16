// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { routinesHubMessages } from "@/features/routines/routines-page.messages";
import { modeMessages } from "@/features/rooms/interface-mode/mode.messages";
import { navigationMessages } from "@/features/rooms/room-navigation.messages";
import { agentTaskSidebarMessages } from "./agent-task-sidebar/agent-task-sidebar.messages";
import { routinesMessages } from "./routines.messages";

import { cadenceLabel, dayHeading, weekdayName } from "./routine-cadence";

const words = zhCN.routines;

function weekly(...weekdays: Parameters<typeof weekdayName>[0][]) {
  return {
    kind: "weekly" as const,
    timezone: "UTC",
    hour: 9,
    minute: 0,
    weekdays,
  };
}

function clock(locale: string) {
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(2026, 0, 1, 9, 0));
}

describe("Routine schedules in the language on screen", () => {
  afterEach(() => resetLanguageForTest());

  it("keeps the English sentences", () => {
    expect(cadenceLabel(weekly("monday"))).toBe("Monday · 9:00 AM");
    expect(cadenceLabel(weekly("friday", "monday", "wednesday"))).toBe(
      "Mon, Wed, Fri · 9:00 AM",
    );
    expect(
      cadenceLabel(
        weekly("monday", "tuesday", "wednesday", "thursday", "friday"),
      ),
    ).toBe("Mon–Fri · 9:00 AM");
    expect(cadenceLabel(weekly())).toBe("Weekly · 9:00 AM");
    expect(
      cadenceLabel({ kind: "daily", timezone: "UTC", hour: 18, minute: 30 }),
    ).toBe("Daily · 6:30 PM");
    expect(cadenceLabel({ kind: "every_n_hours", timezone: "UTC" })).toBe(
      "Every hour",
    );
    expect(
      cadenceLabel({
        kind: "every_n_hours",
        timezone: "UTC",
        interval_hours: 3,
      }),
    ).toBe("Every 3 hours");
    expect(dayHeading(new Date(2026, 9, 30), new Date(2026, 9, 28))).toEqual({
      day: "Oct 30",
      distance: "in 2 days",
    });
  });

  it("words the pattern from the catalog and names days and times with Intl", async () => {
    await setLanguage("zh-CN");
    const time = clock("zh-CN");
    expect(
      cadenceLabel(
        weekly("monday", "tuesday", "wednesday", "thursday", "friday"),
      ),
    ).toBe(words.mondayToFridayAt.replace("{time}", time));
    const days = (["monday", "wednesday"] as const)
      .map((day) => weekdayName(day, "short"))
      .join(words.weekdaySeparator);
    expect(weekdayName("monday", "short")).not.toBe("Mon");
    expect(cadenceLabel(weekly("wednesday", "monday"))).toBe(
      words.weekdaysAt.replace("{days}", days).replace("{time}", time),
    );
    expect(
      cadenceLabel({
        kind: "every_n_hours",
        timezone: "UTC",
        interval_hours: 3,
      }),
    ).toBe(words.everyHours.other.replace("{count}", "3"));
    expect(dayHeading(new Date(2026, 9, 29), new Date(2026, 9, 28)).day).toBe(
      words.tomorrow,
    );
    expect(
      dayHeading(new Date(2026, 9, 30), new Date(2026, 9, 28)).distance,
    ).toBe(words.inDays.other.replace("{count}", "2"));
  });

  it("uses unified Automation / simplified-Chinese terminology without legacy Routine or li-cheng drift", async () => {
    expect(translate(navigationMessages.routines)).toBe("Automations");
    expect(translate(routinesHubMessages.title)).toBe("Automations");
    expect(translate(routinesHubMessages.newRoutine)).toBe("New automation");
    expect(translate(routinesMessages.routines)).toBe("Automations");
    expect(translate(routinesMessages.newRoutine)).toBe("New automation");
    expect(translate(agentTaskSidebarMessages.newRoutine)).toBe(
      "New Automation",
    );
    expect(translate(modeMessages.routines)).toBe("Automations");
    expect(translate(modeMessages.schedule)).toBe("Set as an Automation");

    await setLanguage("zh-CN");
    expect(translate(navigationMessages.routines)).toBe("\u81ea\u52a8\u5316");
    expect(translate(routinesHubMessages.title)).toBe("\u81ea\u52a8\u5316");
    expect(translate(routinesHubMessages.newRoutine)).toBe(
      "\u65b0\u5efa\u81ea\u52a8\u5316",
    );
    expect(translate(routinesMessages.routines)).toBe("\u81ea\u52a8\u5316");
    expect(translate(routinesMessages.newRoutine)).toBe(
      "\u65b0\u5efa\u81ea\u52a8\u5316",
    );
    expect(translate(agentTaskSidebarMessages.newRoutine)).toBe(
      "\u65b0\u5efa\u81ea\u52a8\u5316",
    );
    expect(
      Object.values(zhCN.routineP2).every((entry) => {
        const values =
          typeof entry === "string" ? [entry] : Object.values(entry);
        return values.every(
          (text) => !/\u4f8b\u7a0b|\bRoutines?\b/iu.test(text),
        );
      }),
    ).toBe(true);
    expect(
      cadenceLabel({
        kind: "rrule",
        timezone: "UTC",
        rrule: "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
      }),
    ).toContain("\u7b2c 1 \u4e2a");
    expect(translate(modeMessages.routines)).toBe("\u81ea\u52a8\u5316");
    expect(translate(modeMessages.schedule)).toBe(
      "\u8bbe\u4e3a\u81ea\u52a8\u5316",
    );

    const zhRoutineValues = [
      ...Object.values(zhCN.routines),
      ...Object.values(zhCN.routinesHub),
      ...Object.values(zhCN.routineRuns),
      zhCN.navigation.routines,
      zhCN.agentTaskSidebar.newRoutine,
      zhCN.interfaceMode.routines,
      zhCN.interfaceMode.schedule,
      zhCN.interfaceMode.routineBenefit,
    ].flatMap((entry) =>
      typeof entry === "string" ? [entry] : Object.values(entry),
    );
    for (const value of zhRoutineValues) {
      expect(value).not.toMatch(/\bRoutines?\b/iu);
      expect(value).not.toContain("\u4f8b\u7a0b");
    }
    expect(zhCN.routines.quietWhenUnchangedLabel).toBeTruthy();
    expect(zhCN.routines.failLoudOnMissingSourceLabel).toBeTruthy();
    expect(zhCN.routinesHub.eventUpgradeTitle).toBeTruthy();
  });
});
