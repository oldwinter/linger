import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { useMeetings } from "./memory-queries";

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

describe("useMeetings Go null-slice safety", () => {
  it("resolves to an empty list when /memory?kind=meeting returns items: null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: null as unknown as TeamHubMemoryEntry[],
      next_cursor: null as unknown as string,
    }));

    const { result } = renderHook(() => useMeetings("tenant-northstar"), {
      wrapper: makeWrapper(runtime),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  it("continues paginating when an intermediate page returns items: null", async () => {
    const runtime = createTestTeamHubRuntime();
    const meeting: TeamHubMemoryEntry = {
      content: "",
      id: "meeting-page-2",
      kind: "meeting",
      path: "Meetings/2026/12/14/Meeting 09-00-00",
      summary: "",
      title: "Meeting 09-00-00",
      updated_at: "2026-12-14T09:00:00Z",
    };
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => {
      if (!query.get("cursor")) {
        return {
          items: null as unknown as TeamHubMemoryEntry[],
          next_cursor: "cursor-2",
        };
      }
      return {
        items: [null as unknown as TeamHubMemoryEntry, meeting],
        next_cursor: null as unknown as string,
      };
    });

    const { result } = renderHook(() => useMeetings("tenant-northstar"), {
      wrapper: makeWrapper(runtime),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([meeting]);
  });
});
