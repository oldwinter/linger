// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import { TeachTaskDryRunPanel } from "./teach-task-dry-run-panel";
import type { TeachTaskSkillDraft } from "./types";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeDryRun(
  overrides: Pick<
    TeachTaskSkillDraft["dryRuns"][number],
    "id" | "mode" | "runAtIso" | "status" | "summary"
  >,
): TeachTaskSkillDraft["dryRuns"][number] {
  return {
    checkedSteps: 2,
    guardedRedlines: 3,
    maskedInputsProtected: 1,
    sampleInput: "Sample batch",
    ...overrides,
  };
}

function makeDraft(): TeachTaskSkillDraft {
  return {
    approvalRedlines: {
      confirmDestructive: true,
      confirmExternalSend: true,
      confirmFormSubmit: true,
      confirmPayment: true,
      customRules: [],
    },
    dryRuns: [
      makeDryRun({
        id: "run-same",
        mode: "assistant_live",
        runAtIso: "2026-12-26T06:15:09.000Z",
        status: "passed",
        summary: "Same-day pass",
      }),
      makeDryRun({
        id: "run-prior-day",
        mode: "local_preview",
        runAtIso: "2026-12-20T06:15:09.000Z",
        status: "passed",
        summary: "Prior-day pass",
      }),
      makeDryRun({
        id: "run-prior-year",
        mode: "local_preview",
        runAtIso: "2025-11-15T06:15:09.000Z",
        status: "needs_review",
        summary: "Prior-year review",
      }),
      makeDryRun({
        id: "run-invalid",
        mode: "local_preview",
        runAtIso: "2026-02-30T01:02:03Z",
        status: "failed",
        summary: "Invalid ISO date",
      }),
      makeDryRun({
        id: "run-empty",
        mode: "local_preview",
        runAtIso: "",
        status: "failed",
        summary: "Empty timestamp",
      }),
    ],
    fallbackHandling: [],
    id: "draft-1",
    passedDryRunCount: 2,
    requiredAccounts: [],
    scenarioAndTriggers: "Export report",
    slug: "weekly-export",
    steps: [],
    successCriteria: [],
    summary: "Weekly export",
    targetAgentActorId: "actor-1",
    title: "Weekly export",
    updatedAtIso: "2026-12-26T06:15:09.000Z",
    versionMinor: 1,
  };
}

describe("TeachTaskDryRunPanel timestamps (#2171)", () => {
  it("formats same-day, prior-day, prior-year, and invalid runAtIso in en and zh-CN", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T08:30:00.000Z"));
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const dtfSpy = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function MockDateTimeFormat(locales, options) {
        return new OriginalDateTimeFormat(locales, {
          timeZone: "Asia/Shanghai",
          ...options,
        });
      });
    try {
      const draft = makeDraft();
      const { container, rerender } = render(
        <TeachTaskDryRunPanel
          draft={draft}
          onPromoteToAutomation={vi.fn()}
          onRunDryRun={vi.fn()}
          promoting={false}
          runningDryRun={false}
        />,
      );

      const getTimes = () =>
        Array.from(
          container.querySelectorAll(
            '[data-testid="teach-task-dry-run-history"] > li',
          ),
        ).map(
          (li) =>
            li
              .querySelector("time, .tabular-nums.text-muted-foreground")
              ?.textContent?.trim() ?? "",
        );

      expect(getTimes()).toEqual([
        "14:15:09",
        "Dec 20, 14:15:09",
        "Nov 15, 2025, 14:15:09",
        "\u2014",
        "\u2014",
      ]);

      await setLanguage("zh-CN");
      rerender(
        <TeachTaskDryRunPanel
          draft={draft}
          onPromoteToAutomation={vi.fn()}
          onRunDryRun={vi.fn()}
          promoting={false}
          runningDryRun={false}
        />,
      );

      expect(getTimes()).toEqual([
        "14:15:09",
        "12\u670820\u65e5 14:15:09",
        "2025\u5e7411\u670815\u65e5 14:15:09",
        "\u2014",
        "\u2014",
      ]);
    } finally {
      vi.useRealTimers();
      dtfSpy.mockRestore();
    }
  });
});
