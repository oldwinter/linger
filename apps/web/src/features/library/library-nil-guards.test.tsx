import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LibraryDocumentsPage } from "./library-documents-page";

afterEach(cleanup);

describe("Library nil payload guards (#621)", () => {
  it("renders cleanly when /v0/library/documents returns items: null and documents omit owner", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/library/documents", ({ query }) => {
      if (query.get("view") === "recent") {
        return {
          items: [
            {
              id: "doc-recent-no-owner",
              tenant_id: "tenant-northstar",
              title: "Recent Ownerless Doc",
              kind: "native",
              updated_at: "2026-12-08T00:00:00Z",
              owner: null,
              from: [],
              capabilities: { edit: true, export: true, manage: true },
            },
          ],
          page: { has_more: false },
        };
      }
      return {
        items: null,
        page: { has_more: false },
      };
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/document-tree", () => ({
      items: [
        {
          id: "node-doc-no-owner",
          node_kind: "document",
          sort_order: 0,
          document: {
            id: "doc-no-owner",
            tenant_id: "tenant-northstar",
            title: "Ownerless Architecture Doc",
            kind: "native",
            updated_at: "2026-12-08T00:00:00Z",
            owner: null,
            capabilities: { edit: true, export: true, manage: true },
          },
        },
      ],
    }));

    const router = createMemoryRouter(
      [
        {
          element: <LibraryDocumentsPage />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library"] },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      (await screen.findAllByText("Ownerless Architecture Doc")).length,
    ).toBeGreaterThan(0);
    expect(
      (await screen.findAllByText("Recent Ownerless Doc")).length,
    ).toBeGreaterThan(0);
  });

  it("ignores null items in /document-tree and never renders 1970 for null updated_at (#1406)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/document-tree", () => ({
      items: [
        null as never,
        {
          id: "folder-valid",
          name: "Engineering Specs",
          node_kind: "folder",
          sort_order: 0,
          updated_at: null as never,
        },
        {
          document: {
            capabilities: { edit: true, export: true, manage: true },
            id: "doc-null-updated",
            kind: "native",
            owner: null,
            tenant_id: "tenant-northstar",
            title: "Undated Spec Doc",
            updated_at: null as never,
          },
          document_id: "doc-null-updated",
          id: "node-doc-null-updated",
          node_kind: "document",
          sort_order: 1,
        },
      ],
    }));

    const router = createMemoryRouter(
      [
        {
          element: <LibraryDocumentsPage />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library"] },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      (await screen.findAllByText("Engineering Specs")).length,
    ).toBeGreaterThan(0);
    expect(
      (await screen.findAllByText("Undated Spec Doc")).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/1970/)).toBeNull();
  });
});
