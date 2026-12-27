// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamHubNeedsYouInbox } from "@/features/teamhub/teamhub-types";

import { setLanguage } from "@/i18n/language";
import handoffBriefZhCN from "@/i18n/locales/lingerx/handoff-brief.zh-CN.json";
import { handoffBriefMessages as m } from "./handoff-brief.messages";
import { HandoffBriefPanel } from "./handoff-brief-panel";
import {
  readHandoffBriefState,
  writeHandoffBriefState,
} from "./handoff-brief-storage";

const EMPTY_INBOX: TeamHubNeedsYouInbox = {
  generated_at: "2026-12-25T10:00:00Z",
  counts: { needs_you: 0, waiting: 0, snoozed: 0 },
  decisions: [],
  waiting_work_items: [],
  herdr_terminals: [],
};

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("HandoffBriefPanel cross-tenant localStorage isolation", () => {
  it("never overwrites tenant-b storage with tenant-a state when switching tenantId", () => {
    writeHandoffBriefState("tenant-a", {
      draft: "Tenant A confidential handoff draft",
      seenIds: ["attempt-a-1"],
      snoozedUntil: {},
    });
    writeHandoffBriefState("tenant-b", {
      draft: "Tenant B original handoff draft",
      seenIds: ["attempt-b-1"],
      snoozedUntil: {},
    });

    const { rerender } = render(
      <HandoffBriefPanel
        failedRooms={[]}
        inbox={EMPTY_INBOX}
        onClose={vi.fn()}
        runningTasks={[]}
        tenantId="tenant-a"
        workItems={[]}
      />,
    );

    // Generate brief on tenant-a and edit draft.
    fireEvent.click(screen.getByTestId("handoff-brief-generate"));
    const draftAreaA = screen.getByRole("textbox");
    fireEvent.change(draftAreaA, {
      target: { value: "Tenant A edited confidential brief" },
    });
    expect(readHandoffBriefState("tenant-a").draft).toBe(
      "Tenant A edited confidential brief",
    );

    // Switch tenantId while mounted.
    rerender(
      <HandoffBriefPanel
        failedRooms={[]}
        inbox={EMPTY_INBOX}
        onClose={vi.fn()}
        runningTasks={[]}
        tenantId="tenant-b"
        workItems={[]}
      />,
    );

    // Tenant B's persisted storage must remain intact (never clobbered by Tenant A).
    expect(readHandoffBriefState("tenant-b")).toEqual({
      draft: "Tenant B original handoff draft",
      seenIds: ["attempt-b-1"],
      snoozedUntil: {},
    });
    expect(readHandoffBriefState("tenant-a").draft).toBe(
      "Tenant A edited confidential brief",
    );
  });
});

describe("HandoffBriefPanel initial empty-state copy (#2437)", () => {
  it("shows distinct initial guidance instead of repeating startHint in English and zh-CN", async () => {
    const view = render(
      <HandoffBriefPanel
        failedRooms={[]}
        inbox={EMPTY_INBOX}
        onClose={vi.fn()}
        runningTasks={[]}
        tenantId="tenant-copy-en"
        workItems={[]}
      />,
    );

    const startHintMatchesEn = screen.getAllByText(m.startHint.source);
    expect(startHintMatchesEn).toHaveLength(1);
    const emptyPromptEn = screen.getByTestId("handoff-brief-empty-prompt");
    expect(emptyPromptEn).toBeVisible();
    expect(emptyPromptEn.textContent?.trim()).not.toBe(m.startHint.source);
    expect(emptyPromptEn).toHaveTextContent(m.generate.source);

    await setLanguage("zh-CN");
    try {
      view.rerender(
        <HandoffBriefPanel
          failedRooms={[]}
          inbox={EMPTY_INBOX}
          onClose={vi.fn()}
          runningTasks={[]}
          tenantId="tenant-copy-zh"
          workItems={[]}
        />,
      );

      const startHintZh = handoffBriefZhCN.handoffBriefLingerx.startHint;
      expect(screen.getAllByText(startHintZh)).toHaveLength(1);
      const emptyPromptZh = screen.getByTestId("handoff-brief-empty-prompt");
      expect(emptyPromptZh).toBeVisible();
      expect(emptyPromptZh.textContent?.trim()).not.toBe(startHintZh);
      expect(emptyPromptZh).toHaveTextContent(
        handoffBriefZhCN.handoffBriefLingerx.generate,
      );
    } finally {
      await setLanguage("en");
    }
  });
});
