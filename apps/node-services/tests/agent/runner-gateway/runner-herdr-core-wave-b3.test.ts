import { describe, expect, it } from "vitest";

import {
  HERDR_CORE_TOOL_NAMES,
  isHerdrCoreToolName,
} from "../../../src/agent/runner-gateway/runner-herdr-core.js";

describe("herdr-core Wave B3 runner gateway contracts", () => {
  it("allowlists all 25 Wave B3 owner UX and lifecycle tools", () => {
    const waveB3Tools = [
      "sleep_settings_get",
      "sleep_settings_set",
      "archive_list",
      "archive_create",
      "archive_conversation",
      "archive_reopen",
      "archive_delete",
      "rewind_points",
      "rewind_preview",
      "rewind",
      "branch",
      "search",
      "mutes_set",
      "pins_set",
      "scheduled_send_list",
      "scheduled_send_set",
      "scheduled_send_delete",
      "schedule_resume_set",
      "schedule_resume_delete",
      "models_list",
      "permission_mode_set",
      "recap_get",
      "recap_generate",
      "replies_generate",
      "landed_check",
    ] as const;

    for (const tool of waveB3Tools) {
      expect(isHerdrCoreToolName(tool)).toBe(true);
      expect(HERDR_CORE_TOOL_NAMES).toContain(tool);
    }
    expect(isHerdrCoreToolName("skill_install")).toBe(false);
    expect(isHerdrCoreToolName("delete_chat")).toBe(false);
  });
});
