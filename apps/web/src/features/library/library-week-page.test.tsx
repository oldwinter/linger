import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocument } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { LibraryWeekPage } from "./library-week-page";

function changed(
  template: TeamHubDocument,
  id: string,
  title: string,
  updatedAt: string,
): TeamHubDocument {
  return { ...template, id, title, updated_at: updatedAt };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 14, 12));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("LibraryWeekPage", () => {
  it("lists this week's files and leaves last month out", async () => {
    const runtime = createTestTeamHubRuntime();
    const template = (
      await teamHubData(
        runtime.client.api.GET("/v0/library/documents", {
          params: { query: { limit: 1, view: "recent" } },
        }),
      )
    ).items[0]!;
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: [
        changed(
          template,
          "document-brief",
          "Launch brief.md",
          new Date(2026, 10, 12, 16).toISOString(),
        ),
        changed(
          template,
          "document-notes",
          "Standup notes.md",
          new Date(2026, 10, 12, 9).toISOString(),
        ),
        changed(
          template,
          "document-old",
          "Old plan.md",
          new Date(2026, 9, 1, 9).toISOString(),
        ),
      ],
      page: { has_more: false },
    }));
    const router = createMemoryRouter(
      [
        { element: <LibraryWeekPage />, path: "/t/:tenantId/library/changed" },
        {
          element: <p>Opened the file</p>,
          path: "/t/:tenantId/documents/:documentId",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/changed"] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/2 files changed/)).toHaveTextContent(
      "2 files changed. Thu, Nov 12 held the most, with 2.",
    );
    expect(
      screen.getByRole("link", { name: "Back to Library" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library");

    expect(
      screen.getByRole("link", { name: "The week in memory" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library/week");
    const thursday = screen.getByRole("region", { name: "Thu, Nov 12" });
    expect(
      within(thursday).getByRole("link", { name: /Launch brief\.md/ }),
    ).toHaveAttribute("href", "/t/tenant-northstar/documents/document-brief");
    expect(screen.queryByRole("link", { name: /Old plan\.md/ })).toBeNull();
    expect(screen.queryByText(/more changes/)).toBeNull();
  });

  it("offers a Retry button when library documents fail to load", async () => {
    const runtime = createTestTeamHubRuntime();
    let failed = true;
    runtime.server.on("GET", "/v0/library/documents", () => {
      if (failed) {
        return teamHubErrorResponse(500, "UNAVAILABLE", "Library down");
      }
      return { items: [], page: { has_more: false } };
    });
    const router = createMemoryRouter(
      [{ element: <LibraryWeekPage />, path: "/t/:tenantId/library/changed" }],
      { initialEntries: ["/t/tenant-northstar/library/changed"] },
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
      "The library could not be loaded.",
    );
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("The library was quiet this week."),
    ).toBeVisible();
  });

  it("handles null items, null page, missing owner, and invalid dates without crashing (#2547)", async () => {
    const runtime = createTestTeamHubRuntime();
    const template = (
      await teamHubData(
        runtime.client.api.GET("/v0/library/documents", {
          params: { query: { limit: 1, view: "recent" } },
        }),
      )
    ).items[0]!;
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: [
        null as never,
        {
          ...changed(
            template,
            "doc-ownerless-week",
            "Ownerless update.md",
            new Date(2026, 10, 12, 16).toISOString(),
          ),
          owner: null as never,
        },
        changed(template, "doc-bad-date", "Bad date.md", "not-a-valid-date"),
      ],
      page: null as never,
    }));

    const router = createMemoryRouter(
      [{ element: <LibraryWeekPage />, path: "/t/:tenantId/library/changed" }],
      { initialEntries: ["/t/tenant-northstar/library/changed"] },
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

    expect(
      await screen.findByRole("link", { name: /Ownerless update\.md/ }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: /Bad date\.md/ })).toBeNull();
    expect(screen.queryByText(/more changes/)).toBeNull();
  });
});
