import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { UpNextPage } from "./up-next-page";

function meeting(id: string, path: string): TeamHubMemoryEntry {
  return {
    content: "",
    id,
    kind: "meeting",
    meeting: {
      capture_id: id,
      recording_document_id: "audio",
      recording_filename: "room.m4a",
      recording_version_id: "v1",
      started_at: "2026-10-01T09:00:00Z",
      summary_ready: false,
      transcript_document_id: "transcript",
      transcript_version_id: "v1",
    },
    path,
    summary: "",
    title: path,
    updated_at: "2026-10-01T09:00:00Z",
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 1, 16, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Up next", () => {
  it("counts down to the closest meeting and opens it", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items:
        query.get("kind") === "meeting"
          ? [
              meeting("morning", "Meetings/2026/10/01/Meeting 09-05-00"),
              meeting("afternoon", "Meetings/2026/10/01/Meeting 17-41-02"),
            ]
          : [],
    }));
    const router = createMemoryRouter(
      [
        { element: <UpNextPage />, path: "/t/:tenantId/library/up-next" },
        {
          element: <p>Opened the meeting</p>,
          path: "/t/:tenantId/library/meetings",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/up-next"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("01:41:02")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Back to Library" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library");
    expect(screen.getByRole("status")).toHaveTextContent(
      "It starts in 1 hour 42 minutes.",
    );
    expect(
      screen.getByRole("link", { name: "Open this meeting" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/meetings?entry=afternoon",
    );
  });

  it("shows a Retry button when meetings fail to load", async () => {
    const runtime = createTestTeamHubRuntime();
    let failed = true;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => {
      if (failed) {
        return teamHubErrorResponse(500, "UNAVAILABLE", "Clock error");
      }
      return {
        items:
          query.get("kind") === "meeting"
            ? [meeting("afternoon", "Meetings/2026/10/01/Meeting 17-41-02")]
            : [],
      };
    });
    const router = createMemoryRouter(
      [{ element: <UpNextPage />, path: "/t/:tenantId/library/up-next" }],
      { initialEntries: ["/t/tenant-northstar/library/up-next"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The clock could not be read.",
    );
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("01:41:02")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Back to Library" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library");
  });

  it("reads upcoming calendar events from briefing-context even when there are no recorded meetings", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/memory", () => ({ items: [] }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-companion/briefing-context",
        () => ({
          away_recap: [],
          calendar_events: [
            {
              title: "Architecture Sync",
              start_time: new Date(2026, 9, 1, 16, 30, 0).toISOString(),
              location: "Room 4B",
              notes: "Review local mesh failover",
            },
            {
              title: "Release Retrospective",
              start_time: new Date(2026, 9, 2, 10, 0, 0).toISOString(),
            },
          ],
          generated_at: new Date(2026, 9, 1, 16, 0, 0).toISOString(),
          look_around_highlights: [],
          meeting_follow_ups: [],
          pocket_notes: [],
        }),
      );
    const router = createMemoryRouter(
      [{ element: <UpNextPage />, path: "/t/:tenantId/library/up-next" }],
      { initialEntries: ["/t/tenant-northstar/library/up-next"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("30:00")).toBeVisible();
    expect(screen.getByText("Architecture Sync is next.")).toBeVisible();
    expect(screen.getAllByText("Location: Room 4B").length).toBeGreaterThan(0);
    expect(screen.getByText("Release Retrospective")).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Open this meeting" }),
    ).toBeNull();
  });
});
