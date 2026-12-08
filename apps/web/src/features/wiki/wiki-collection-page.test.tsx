import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { WikiCollectionPage } from "./wiki-collection-page";
import {
  serveWikiDocuments,
  serveWikiStatus,
  wikiDocument,
  wikiStatus,
} from "./wiki.test-support";

function renderCollection(path: string, runtime = createTestTeamHubRuntime()) {
  const router = createMemoryRouter(
    [
      {
        element: <WikiCollectionPage />,
        path: "/t/:tenantId/library/wiki/:collection",
      },
    ],
    { initialEntries: [path] },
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
}

describe("WikiCollectionPage", () => {
  it("shows a Back to Wiki link on unknown collection routes", () => {
    renderCollection("/t/tenant-northstar/library/wiki/unknown-section");

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wiki collection unavailable.",
    );
    expect(screen.getByRole("link", { name: "Back to Wiki" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/wiki?tab=wiki",
    );
  });

  it("offers a Retry button when Wiki collection documents fail to load", async () => {
    const runtime = createTestTeamHubRuntime();
    let failed = true;
    const projectPage = wikiDocument("project-1", "Atlas.md", "wiki_page");
    projectPage.from[0]!.page_key = "projects/atlas.md";

    serveWikiStatus(runtime).mockResolvedValue(
      wikiStatus({ published_generation: 0 }),
    );
    serveWikiDocuments(runtime).mockImplementation(() => {
      if (failed) {
        return teamHubErrorResponse(500, "UNAVAILABLE", "Wiki down");
      }
      return {
        items: [projectPage],
        page: { has_more: false },
      };
    });

    renderCollection("/t/tenant-northstar/library/wiki/projects", runtime);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Wiki Documents are unavailable.",
    );
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: /Atlas/ })).toBeVisible();
  });
});
