import { describe, expect, it } from "vitest";

import {
  createWorkItemDashboardFilters,
  EMPTY_WORK_ITEM_DASHBOARD_FILTERS,
  hasWorkItemDashboardNarrowingFilters,
  type WorkItemDashboardFilters,
} from "./work-item-dashboard-filters";
import { workItemBoardViewUrl } from "./work-item-board-view-link";
import {
  createWorkItemDashboardSort,
  DEFAULT_WORK_ITEM_DASHBOARD_SORT,
  type WorkItemDashboardSort,
} from "./work-item-sort";

import {
  DEFAULT_WORK_ITEM_VIEW_MODE,
  parseExplicitWorkItemViewMode,
  parseWorkItemDashboardScope,
  type WorkItemDashboardScope,
  type WorkItemViewMode,
} from "./work-item-view-mode";

const origin = "https://app.example";
const tenantId = "tenant-northstar";
const boardUrl = "https://app.example/t/tenant-northstar/dashboard";

function viewUrl(
  filters: WorkItemDashboardFilters,
  sort: WorkItemDashboardSort = DEFAULT_WORK_ITEM_DASHBOARD_SORT,
  options?: {
    scope?: WorkItemDashboardScope;
    viewMode?: WorkItemViewMode;
  },
) {
  return workItemBoardViewUrl({
    filters,
    origin,
    scope: options?.scope,
    sort,
    tenantId,
    viewMode: options?.viewMode,
  });
}

describe("workItemBoardViewUrl", () => {
  it("includes explicit default view mode when nothing narrows the dashboard", () => {
    expect(viewUrl({ ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS })).toBe(
      `${boardUrl}?view=${DEFAULT_WORK_ITEM_VIEW_MODE}`,
    );
  });

  it("keeps the title query and explicit view mode", () => {
    expect(
      viewUrl({ ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS, text: "release PLAN" }),
    ).toBe(`${boardUrl}?q=release+PLAN&view=list`);
  });

  it("writes every filter, sort, view, and tab in one order, whatever order they were set in", () => {
    const first: WorkItemDashboardFilters = {
      room: "room-gtm-launch",
      goal: "",
      text: "release PLAN",
      state: "waiting",
      priority: "high",
      assignment: "mine",
      execution: "running",
      archived: true,
    };
    const second: WorkItemDashboardFilters = {
      archived: true,
      execution: "running",
      assignment: "mine",
      priority: "high",
      state: "waiting",
      text: "release PLAN",
      goal: "",
      room: "room-gtm-launch",
    };

    expect(
      viewUrl(first, "priority", { scope: "completed", viewMode: "board" }),
    ).toBe(
      `${boardUrl}?room=room-gtm-launch&q=release+PLAN&state=waiting&priority=high&assignment=mine&execution=running&archived=true&sort=priority&view=board&tab=completed`,
    );
    expect(
      viewUrl(second, "priority", { scope: "completed", viewMode: "board" }),
    ).toBe(
      viewUrl(first, "priority", { scope: "completed", viewMode: "board" }),
    );
  });

  it("drops a sort at the default and keeps one that differs", () => {
    expect(viewUrl({ ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS }, "updated")).toBe(
      `${boardUrl}?view=list`,
    );
    expect(viewUrl({ ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS }, "newest")).toBe(
      `${boardUrl}?sort=newest&view=list`,
    );
  });

  it("encodes spaces and text outside ASCII", () => {
    expect(
      viewUrl({
        ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS,
        text: "\u8a2d\u8a08 review",
      }),
    ).toBe(`${boardUrl}?q=%E8%A8%AD%E8%A8%88+review&view=list`);
  });

  it("preserves explicit scope tab and view mode for recipients", () => {
    const url = new URL(
      viewUrl({ ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS }, "updated", {
        scope: "all",
        viewMode: "board",
      }),
    );
    expect(url.toString()).toBe(`${boardUrl}?view=board&tab=all`);
    expect(parseExplicitWorkItemViewMode(url.searchParams.get("view"))).toBe(
      "board",
    );
    expect(parseWorkItemDashboardScope(url.searchParams.get("tab"))).toBe(
      "all",
    );
  });

  it("parses back into the view it links to", () => {
    const filters: WorkItemDashboardFilters = {
      archived: true,
      assignment: "unassigned",
      execution: "waiting_for_approval",
      goal: "goal_q2_launch",
      priority: "urgent",
      room: "room-gtm-launch",
      state: "waiting",
      text: "\u8a2d\u8a08 review",
    };

    const url = new URL(viewUrl(filters, "newest"));

    expect(createWorkItemDashboardFilters(url.searchParams)).toEqual(filters);
    expect(createWorkItemDashboardSort(url.searchParams.get("sort"))).toBe(
      "newest",
    );
  });

  it("parses the bare link back to the default board", () => {
    const params = new URL(viewUrl({ ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS }))
      .searchParams;

    expect(createWorkItemDashboardFilters(params)).toEqual(
      EMPTY_WORK_ITEM_DASHBOARD_FILTERS,
    );
    expect(createWorkItemDashboardSort(params.get("sort"))).toBe(
      DEFAULT_WORK_ITEM_DASHBOARD_SORT,
    );
  });

  // "Clear filters" owns every filter including Room, but not sort, so the
  // link is the reference for which filters are still at their defaults.
  it("agrees with Clear filters about what is still at its default", () => {
    const cases: WorkItemDashboardFilters[] = [
      { ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS },
      { ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS, room: "room-gtm-launch" },
      { ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS, goal: "goal_q2_launch" },
      { ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS, text: "release" },
      { ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS, priority: "high" },
      { ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS, assignment: "mine" },
      { ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS, execution: "running" },
      { ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS, archived: true },
      {
        ...EMPTY_WORK_ITEM_DASHBOARD_FILTERS,
        priority: "urgent",
        room: "room-gtm-launch",
        text: "release PLAN",
      },
    ];

    for (const filters of cases) {
      const params = new URL(viewUrl(filters, "newest")).searchParams;
      params.delete("sort");
      params.delete("view");
      params.delete("tab");

      expect(hasWorkItemDashboardNarrowingFilters(filters)).toBe(
        params.size > 0,
      );
    }
  });
});
