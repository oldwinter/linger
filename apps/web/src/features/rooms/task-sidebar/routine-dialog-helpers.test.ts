import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import { buildInitialRoutineDraft } from "./routine-dialog-helpers";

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
