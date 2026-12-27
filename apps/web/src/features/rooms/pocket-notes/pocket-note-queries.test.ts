import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import type { TeamHubPocketNotePage } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  fetchTodayPocketNote,
  pocketNotesQueryKey,
  pocketNotesQueryOptions,
  removePocketNote,
  replacePocketNotesFirstPage,
  storeTodayPocketNote,
} from "./pocket-note-queries";

describe("pocket-note-queries", () => {
  it("handles page: null and items: null from pocket-notes pagination without throwing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [],
      page: null,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const options = pocketNotesQueryOptions(runtime.client, "tenant-a");
    const data = await queryClient.fetchInfiniteQuery(options);

    expect(data.pages).toHaveLength(1);
    expect(data.pages[0]?.items).toEqual([]);
    expect(
      options.getNextPageParam(
        { items: [], page: null } as unknown as TeamHubPocketNotePage,
        [],
        undefined,
        [],
      ),
    ).toBeUndefined();
  });

  it("filters null entries and normalizes items: null across pagination", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/pocket-notes",
      ({ query }) =>
        query.get("cursor") === "page-2"
          ? {
              items: null,
              page: null,
              today: "2026-12-26",
            }
          : {
              items: [
                null,
                {
                  date: "2026-12-26",
                  text: "Today note",
                  updated_at: "2026-12-26T08:00:00Z",
                },
              ],
              page: { has_more: true, next_cursor: "page-2" },
              today: "2026-12-26",
            },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const options = pocketNotesQueryOptions(runtime.client, "tenant-a");
    const first = await queryClient.fetchInfiniteQuery(options);
    expect(first.pages[0]?.items).toEqual([
      {
        date: "2026-12-26",
        text: "Today note",
        updated_at: "2026-12-26T08:00:00Z",
      },
    ]);

    const second = await queryClient.fetchInfiniteQuery({
      ...options,
      pages: 2,
    });
    expect(second.pages).toHaveLength(2);
    expect(second.pages[1]?.items).toEqual([]);
    expect(
      options.getNextPageParam(second.pages[1]!, second.pages, "page-2", [
        undefined,
        "page-2",
      ]),
    ).toBeUndefined();
  });

  it("guards cache mutations and fetchTodayPocketNote when pages have null items", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: null,
      page: null,
      today: "2026-12-26",
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(pocketNotesQueryKey("tenant-a"), {
      pageParams: [undefined, "cursor-2"],
      pages: [
        { items: null, page: null, today: "2026-12-26" },
        { items: null, page: null, today: "2026-12-26" },
      ],
    });

    const fetched = await fetchTodayPocketNote(
      runtime.client,
      queryClient,
      "tenant-a",
    );
    expect(fetched).toEqual({ note: undefined, today: "2026-12-26" });

    storeTodayPocketNote(queryClient, "tenant-a", {
      date: "2026-12-26",
      text: "Captured thought",
      updated_at: "2026-12-26T09:00:00Z",
    });

    replacePocketNotesFirstPage(queryClient, "tenant-a", {
      items: null,
      page: null,
      today: "2026-12-26",
    } as unknown as TeamHubPocketNotePage);

    removePocketNote(queryClient, "tenant-a", "2026-12-26");

    const cached = queryClient.getQueryData<{
      pages: TeamHubPocketNotePage[];
    }>(pocketNotesQueryKey("tenant-a"));
    expect(cached?.pages[0]?.items).toEqual([]);
    expect(cached?.pages[1]?.items).toEqual([]);
  });
});
