import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  isInaccessible,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhPopover from "@/i18n/locales/lingerx/activity-popover.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import { RoutinePopoverView } from "./routine-view";

const defaultSummary = "quiet run: no changes or owner action needed";
const customSummary = `${defaultSummary} (project A only)`;

const startedAt = "2026-12-24T02:50:00Z";
const routineId = "daily-check";

function renderHistory(loadRuns: TestRouteHandler) {
  const runtime = createTestTeamHubRuntime();
  const routine: TeamHubRoutine = {
    cadence: { hour: 2, kind: "daily", minute: 50, timezone: "UTC" },
    created_at: startedAt,
    created_by_actor_id: runtime.seed.identity.actors[0]!.id,
    enabled: true,
    id: routineId,
    instruction: "Check for changes",
    name: "Daily check",
    revision: 1,
    room_id: runtime.seed.rooms[0]!.id,
    updated_at: startedAt,
  };
  runtime.server.on("GET", "/v0/routines/{routineId}/runs", loadRuns);

  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <RoutinePopoverView
            itemKey="routine:daily-check"
            nowMs={Date.parse(startedAt)}
            routine={routine}
            tenantId={runtime.seed.tenant.id}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

it.each(["en", "zh-CN"] as const)(
  "exposes quiet runs and localizes only their default summary in %s",
  async (language) => {
    await setLanguage(language);
    renderHistory(() => ({
      items: [
        { status: "skipped_quiet", summary: defaultSummary },
        { status: "skipped_quiet", summary: customSummary },
        { status: "skipped_quiet" },
        { status: "future_status", summary: defaultSummary },
        {
          status: "failed",
          error_message: "Check timed out",
          summary: defaultSummary,
        },
        { status: "succeeded", summary: defaultSummary },
        { status: "canceled" },
        { status: "failed_missing_source" },
      ].map((run, index) => ({
        ...run,
        id: `run-${index}`,
        routine_id: routineId,
        started_at: startedAt,
        trigger_kind: "scheduled",
      })),
      page: { has_more: false },
    }));

    const zh = language === "zh-CN";
    const region = screen.getByRole("region", {
      name: zh ? zhPopover.activityPopover.automationRecentRuns : "Recent runs",
    });
    const rows = await within(region).findAllByRole("listitem");
    const quiet = zh ? "\u9759\u9ed8\u5b8c\u6210" : "Completed quietly";
    const explanation = zh
      ? "\u6ca1\u6709\u53d8\u5316\uff0c\u65e0\u9700\u4f60\u5904\u7406\u3002"
      : "No changes. No action needed.";
    function expectRow(index: number, ...texts: string[]) {
      for (const text of texts) {
        const element = within(rows[index]!).getByText(text);
        expect(element).toBeVisible();
        expect(isInaccessible(element)).toBe(false);
      }
    }
    expectRow(0, quiet, explanation);
    expect(rows[0]).not.toHaveTextContent(defaultSummary);
    expectRow(1, quiet, customSummary);
    expectRow(2, quiet);
    expect(rows[2]).not.toHaveTextContent(explanation);
    expectRow(
      3,
      zh ? zhCN.routineRuns.statusUnknown : "Unknown",
      defaultSummary,
    );
    expectRow(
      4,
      zh ? zhCN.routineRuns.statusFailed : "Failed",
      defaultSummary,
      "Check timed out",
    );
    expectRow(
      5,
      zh ? zhCN.routineRuns.statusSucceeded : "Succeeded",
      defaultSummary,
    );
    expectRow(6, zh ? zhCN.routineRuns.statusCanceled : "Canceled");
    expectRow(
      7,
      zh ? zhCN.routineRuns.statusFailedMissingSource : "Source disconnected",
    );
  },
);

it("distinguishes a failed history request from zero runs and preserves cached quiet completions", async () => {
  await setLanguage("en");
  let page: "error" | "empty" | "quiet" = "error";
  renderHistory(() => {
    if (page === "error") return teamHubErrorResponse(503, "INTERNAL");
    return {
      items:
        page === "empty"
          ? []
          : [
              {
                id: "last-quiet",
                routine_id: routineId,
                started_at: startedAt,
                trigger_kind: "scheduled",
                status: "skipped_quiet",
                summary: defaultSummary,
              },
            ],
      page: { has_more: false },
    };
  });
  const history = within(screen.getByRole("region", { name: "Recent runs" }));
  const refresh = history.getByRole("button", { name: "Refresh" });
  const failure = "Could not load run history.";
  const empty = "No runs recorded yet";
  const quiet = "No changes. No action needed.";

  expect(await history.findByRole("alert")).toHaveTextContent(failure);
  expect(history.queryByText(empty)).toBeNull();

  page = "empty";
  fireEvent.click(refresh);
  expect(await history.findByText(empty)).toBeVisible();
  expect(history.queryByRole("alert")).toBeNull();

  page = "quiet";
  fireEvent.click(refresh);
  expect(await history.findByText(quiet)).toBeVisible();

  page = "error";
  fireEvent.click(refresh);
  expect(await history.findByRole("alert")).toHaveTextContent(failure);
  expect(history.getByText(quiet)).toBeVisible();
  expect(history.queryByText(empty)).toBeNull();
});
