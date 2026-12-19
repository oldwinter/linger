import fc from "fast-check";
import { expect, it } from "vitest";
import {
  createWorkItemDashboardFilters,
  workItemDashboardFiltersSearch,
  workItemDashboardListFilterSearch,
  workItemDashboardListQuery,
} from "../../apps/web/src/features/work-items/work-item-dashboard-filters";

const inputs = fc.record({
  assignment: fc.constantFrom("mine", "all", "unassigned", "", "invalid"),
  archived: fc.constantFrom("true", "false", "1", ""),
  execution: fc.constantFrom(
    "running",
    "waiting_for_approval",
    "failed",
    "canceled",
    "idle",
    "",
    "invalid",
  ),
  room: fc.string(),
  goal: fc.string(),
  q: fc.oneof(fc.string(), fc.constantFrom(" ", " + % & # ", "a\nb", "a ")),
});

const options = { seed: 1768, numRuns: 250 };

it("round trips canonical Dashboard state, including trailing query whitespace", () => {
  fc.assert(
    fc.property(inputs, (params) => {
      const filters = createWorkItemDashboardFilters(
        new URLSearchParams(params),
      );
      const search = workItemDashboardFiltersSearch(filters);
      const restored = createWorkItemDashboardFilters(
        new URLSearchParams(search),
      );
      expect(restored).toEqual(filters);
      expect(workItemDashboardFiltersSearch(restored)).toBe(search);
      expect(restored.text).toBe(params.q.trim() ? params.q : "");
    }),
    options,
  );
});

it("keeps client-side searches local and requests only declared server filters", () => {
  fc.assert(
    fc.property(inputs, fc.boolean(), (params, signedIn) => {
      const filters = createWorkItemDashboardFilters(
        new URLSearchParams(params),
      );
      const query = workItemDashboardListQuery(
        filters,
        signedIn ? "actor" : undefined,
      );
      expect(query).toEqual({
        ...(params.archived === "true" && { archived: true }),
        ...(params.assignment === "mine" &&
          signedIn && { assignee_actor_id: "actor" }),
        ...(!["", "invalid"].includes(params.execution) && {
          execution_status: params.execution,
        }),
      });
      const search = new URLSearchParams(
        workItemDashboardListFilterSearch(filters),
      );
      for (const key of ["room", "goal", "q"])
        expect(search.has(key)).toBe(false);
    }),
    options,
  );
});
