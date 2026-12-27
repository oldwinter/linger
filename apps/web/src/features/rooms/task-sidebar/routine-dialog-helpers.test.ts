import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  buildInitialRoutineDraft,
  GRACE_PRESETS,
} from "./routine-dialog-helpers";
import { routinesMessages as m } from "./routines.messages";

afterEach(() => resetLanguageForTest());

describe("buildInitialRoutineDraft guided schedule fields", () => {
  it("preserves cadence and unchanged-silence settings for selection-watch setup", () => {
    const draft = buildInitialRoutineDraft(
      undefined,
      undefined,
      {
        cadenceKind: "every_n_minutes",
        instruction: "Recheck only the selected region.",
        intervalMinutes: 60,
        mode: "recurring",
        name: "Selected region watch",
        quietWhenUnchanged: false,
      },
      translate,
    );

    expect(draft.mode).toBe("recurring");
    expect(draft.kind).toBe("every_n_minutes");
    expect(draft.intervalMinutes).toBe(60);
    expect(draft.quietWhenUnchanged).toBe(false);
    expect(draft.instruction).toBe("Recheck only the selected region.");
  });
});

describe("GRACE_PRESETS", () => {
  it("uses localized unit messages while preserving the API values", async () => {
    expect(GRACE_PRESETS.map((preset) => preset.value)).toEqual([
      "",
      "15",
      "60",
      "360",
    ]);

    await setLanguage("zh-CN");
    expect(
      GRACE_PRESETS.map((preset) =>
        preset.label && preset.count !== undefined
          ? translate(preset.label, { count: preset.count })
          : translate(m.missedRunGraceNone),
      ),
    ).toEqual([
      zhCN.routines.missedRunGraceNone,
      zhCN.routines.minutesShort.replace("{count}", "15"),
      zhCN.routines.hoursShort.replace("{count}", "1"),
      zhCN.routines.hoursShort.replace("{count}", "6"),
    ]);
  });
});
