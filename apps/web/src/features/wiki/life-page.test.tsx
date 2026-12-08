import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { LifePage } from "./life-page";

describe("LifePage", () => {
  it("shows a localized friendly error instead of raw backend messages and retries on click", async () => {
    const runtime = createTestTeamHubRuntime();
    let failed = true;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/personal-profile", () => {
      if (failed) {
        return teamHubErrorResponse(
          500,
          "INTERNAL_DB_FAILURE",
          "pq: relation personal_profiles_internal_v3 failed",
        );
      }
      return {
        current: {
          profile: {
            background: {
              timeline: [
                {
                  description: "Built LingerX.",
                  details: [],
                  organization: "Northstar",
                  period: "2024–Present",
                  place: "",
                  role: "Engineer",
                },
              ],
            },
          },
        },
      };
    });

    const router = createMemoryRouter(
      [{ element: <LifePage />, path: "/t/:tenantId/library/wiki/life" }],
      { initialEntries: ["/t/tenant-northstar/library/wiki/life"] },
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

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load your life.");
    expect(alert).not.toHaveTextContent("personal_profiles_internal_v3");

    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/Engineer at Northstar/)).toBeVisible();
  });
});
