// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeachTaskDraftEditor } from "./teach-task-draft-editor";
import type { TeachTaskSkillDraft } from "./types";

afterEach(() => {
  cleanup();
});

function createSampleDraft(): TeachTaskSkillDraft {
  return {
    id: "draft-focus-1",
    slug: "weekly-report",
    title: "Weekly Status Report",
    summary: "Compile status notes.",
    targetAgentActorId: "actor-1",
    scenarioAndTriggers: "Every Friday afternoon",
    requiredAccounts: [],
    steps: [],
    successCriteria: ["Initial check"],
    fallbackHandling: ["Retry once"],
    approvalRedlines: {
      confirmExternalSend: true,
      confirmFormSubmit: false,
      confirmPayment: true,
      confirmDestructive: true,
      customRules: ["Ask before deleting rows"],
    },
    versionMinor: 1,
    dryRuns: [],
    passedDryRunCount: 0,
    updatedAtIso: "2026-12-25T09:00:00Z",
  };
}

function ControlledDraftEditorHarness() {
  const [draft, setDraft] = useState<TeachTaskSkillDraft>(createSampleDraft);
  return (
    <TeachTaskDraftEditor
      agents={[
        {
          actor: {
            id: "actor-1",
            tenant_id: "tenant-1",
            kind: "agent",
            display_name: "Another Me",
            created_at: "2026-12-25T09:00:00Z",
          },
          agent_management_id: "agent-mgmt-1",
          agent_type: "anotherme",
          configuration_revision: 1,
          created_by: {
            id: "human-1",
            tenant_id: "tenant-1",
            kind: "human",
            display_name: "Owner",
          },
          description: "Personal assistant",
          instructions: "Help cleanly.",
          runtime: {
            model: "gpt-5",
          },
          skill_bindings: [],
          status: "active",
          visibility_scope: "workspace",
          created_at: "2026-12-25T09:00:00Z",
          updated_at: "2026-12-25T09:00:00Z",
        },
      ]}
      draft={draft}
      onChange={setDraft}
      onSaveSkill={vi.fn()}
      polishing={false}
      saveError={null}
      saving={false}
    />
  );
}

describe("TeachTaskDraftEditor stable row identity and focus preservation", () => {
  it("preserves exact input DOM node identity and focus across consecutive keystrokes in success criteria and fallback handling", () => {
    render(<ControlledDraftEditorHarness />);

    for (const [sectionTestId, initialValue, sequence] of [
      [
        "teach-task-section-4",
        "Initial check",
        [
          "Initial check 1",
          "Initial check 12",
          "Initial check \u4e2d\u6587\u8f93\u5165",
        ],
      ],
      [
        "teach-task-section-5",
        "Retry once",
        [
          "Retry once!",
          "Retry once! \u66f4\u7a33\u59a5",
          "Retry once! \u66f4\u7a33\u59a5\u7684\u515c\u5e95",
        ],
      ],
    ] as const) {
      const section = screen.getByTestId(sectionTestId);
      const inputBefore = within(section).getByDisplayValue(initialValue);
      inputBefore.focus();
      expect(document.activeElement).toBe(inputBefore);

      for (const nextValue of sequence) {
        fireEvent.change(inputBefore, { target: { value: nextValue } });
        const inputAfter = within(section).getByDisplayValue(nextValue);
        expect(inputBefore === inputAfter).toBe(true);
        expect(document.activeElement === inputAfter).toBe(true);
      }
    }
  });
});
