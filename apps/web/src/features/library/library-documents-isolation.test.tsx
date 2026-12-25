import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LibraryDocumentsPage } from "./library-documents-page";

describe("LibraryDocumentsPage cross-tenant state isolation", () => {
  it("resets search query and quick filters when switching tenants", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/document-tree",
      ({ params }) => ({
        items:
          params.tenantId === "tenant-a"
            ? [
                {
                  document: {
                    capabilities: {
                      delete: true,
                      duplicate: true,
                      export: true,
                      rename: true,
                    },
                    document_kind: "markdown",
                    id: "doc_a_1",
                    size_bytes: 1024,
                    title: "Alpha Quarterly Plan.md",
                    updated_at: "2026-12-20T10:00:00Z",
                  },
                  document_id: "doc_a_1",
                  id: "node_a_1",
                  node_kind: "document",
                  sort_order: 0,
                },
              ]
            : [
                {
                  document: {
                    capabilities: {
                      delete: true,
                      duplicate: true,
                      export: true,
                      rename: true,
                    },
                    document_kind: "markdown",
                    id: "doc_b_1",
                    size_bytes: 2048,
                    title: "Beta Runbook.md",
                    updated_at: "2026-12-21T10:00:00Z",
                  },
                  document_id: "doc_b_1",
                  id: "node_b_1",
                  node_kind: "document",
                  sort_order: 0,
                },
              ],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const router = createMemoryRouter(
      [
        {
          element: <LibraryDocumentsPage />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-a/library"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Alpha Quarterly Plan.md")).toBeVisible();
    const searchBox = screen.getByRole("searchbox");
    fireEvent.change(searchBox, { target: { value: "Alpha" } });
    expect(searchBox).toHaveValue("Alpha");

    await act(async () => {
      await router.navigate("/t/tenant-b/library");
    });

    expect(await screen.findByText("Beta Runbook.md")).toBeVisible();
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });
});
