// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ToolBrowserPanel } from "./panels/tool-browser-panel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderBrowserTool(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/settings/tools/browser",
        element: <ToolBrowserPanel />,
      },
    ],
    { initialEntries: ["/t/tenant-northstar/settings/tools/browser"] },
  );

  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("ToolBrowserPanel", () => {
  it("lists signed-in website authorizations and revokes one after confirmation", async () => {
    const runtime = createTestTeamHubRuntime();
    let grants = [
      {
        id: "grant_1",
        agent_actor_id: "actor-another-me",
        agent_display_name: "Another Me",
        site_domain: "github.com",
        scope: "always" as const,
        created_at: "2026-12-18T10:00:00Z",
      },
      {
        id: "grant_2",
        agent_actor_id: "actor-another-me",
        agent_display_name: "Another Me",
        site_domain: "linear.app",
        scope: "once" as const,
        expires_at: "2026-12-21T19:00:00Z",
        created_at: "2026-12-21T18:00:00Z",
      },
    ];

    const revokeSpy = vi.fn(({ params }: { params: { grantId: string } }) => {
      grants = grants.filter((item) => item.id !== params.grantId);
      return undefined;
    });

    runtime.server.on("GET", "/v0/web-search/site-authorizations", () => ({
      items: grants,
    }));
    runtime.server.on(
      "DELETE",
      "/v0/web-search/site-authorizations/{grantId}",
      revokeSpy as never,
    );

    renderBrowserTool(runtime);

    expect(await screen.findByText("github.com")).toBeVisible();
    expect(screen.getByText("Persistent")).toBeVisible();
    expect(screen.getByText("linear.app")).toBeVisible();
    expect(screen.getByText("Temporary (1h)")).toBeVisible();

    fireEvent.click(screen.getByTestId("browser-site-auth-revoke-grant_1"));
    const dialog = await screen.findByRole("dialog", {
      name: "Revoke access to github.com?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));

    await waitFor(() => expect(revokeSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText("github.com")).toBeNull());
    expect(screen.getByText("linear.app")).toBeVisible();
  });

  it("renders a clean empty state when no website authorizations exist", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/web-search/site-authorizations", () => ({
      items: [],
    }));

    renderBrowserTool(runtime);

    expect(
      await screen.findByText("No active website authorizations."),
    ).toBeVisible();
  });

  it("shows explicit error and retry when connected computers fail to load instead of fake empty state (P2-11)", async () => {
    const runtime = createTestTeamHubRuntime();
    let shouldFail = true;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => {
      if (shouldFail) {
        return teamHubErrorResponse(500, "INTERNAL_ERROR", "Computers down");
      }
      return { items: [] };
    });
    runtime.server.on("GET", "/v0/web-search/site-authorizations", () => ({
      items: [],
    }));

    renderBrowserTool(runtime);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load connected computers.",
    );
    expect(screen.queryByText(/No Local Computers connected/u)).toBeNull();

    shouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText(/No Local Computers connected/u),
    ).toBeVisible();
  });
});
