import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { reportDate, usePeriodReports } from "./wiki-period-reports";

function makeWrapper(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
  };
}

describe("usePeriodReports Go null-slice safety", () => {
  it("resolves to an empty list when /memory?kind=daily returns items: null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: null as unknown as TeamHubMemoryEntry[],
      next_cursor: null as unknown as string,
    }));

    const { result } = renderHook(
      () => usePeriodReports("tenant-northstar", "daily"),
      { wrapper: makeWrapper(runtime) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  it("continues paginating weekly reports when an intermediate page returns items: null", async () => {
    const runtime = createTestTeamHubRuntime();
    const weeklyEntry: TeamHubMemoryEntry = {
      content: "",
      date: "2026-12-14",
      id: "weekly-2026-12-14",
      kind: "weekly",
      path: "timeline/weekly/2026-12-14.md",
      summary: "Weekly summary.",
      title: "Weekly 2026-12-14",
      updated_at: "2026-12-14T00:00:00Z",
    };
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => {
      if (!query.get("cursor")) {
        return {
          items: null as unknown as TeamHubMemoryEntry[],
          next_cursor: "weekly-page-2",
        };
      }
      return {
        items: [null as unknown as TeamHubMemoryEntry, weeklyEntry],
        next_cursor: null as unknown as string,
      };
    });

    const { result } = renderHook(
      () => usePeriodReports("tenant-northstar", "weekly"),
      { wrapper: makeWrapper(runtime) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([weeklyEntry]);
  });

  it("handles null path safely in reportDate", () => {
    expect(
      reportDate({
        content: "",
        id: "daily-null-path",
        kind: "daily",
        path: null as unknown as string,
        summary: "",
        title: "",
        updated_at: "2026-12-14T00:00:00Z",
      }),
    ).toBeUndefined();
  });
});
