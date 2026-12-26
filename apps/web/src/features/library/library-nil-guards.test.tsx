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
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LibraryGalleryView } from "./gallery-lingerx/gallery-page";
import { LibraryDocumentsPage } from "./library-documents-page";
import { LibraryTrashDrawer } from "./library-trash-drawer";
import { visibleLibraryDocuments } from "./library-visible-documents";
import { LibraryWeekPage } from "./library-week-page";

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

  it("renders gallery empty state cleanly when items, rooms, and page are null (#2547)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      hidden_count: 0,
      items: null as never,
      page: null as never,
      rooms: null as never,
      total_count: 0,
    }));

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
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

    expect(await screen.findByTestId("gallery-empty-state")).toBeVisible();
    expect(screen.queryByText("Loading images…")).toBeNull();
  });

  it("renders Trash drawer items with missing owner and page: null without crashing or spinner lock (#2547)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", () => ({
      items: [
        null as never,
        {
          id: "doc-trash-ownerless",
          kind: "native",
          owner: null as never,
          size_bytes: 1024,
          tenant_id: "tenant-northstar",
          title: "Orphaned Draft",
          trashed_at: "2026-12-20T08:00:00Z",
        },
        {
          id: "doc-trash-no-owner-key",
          kind: "native",
          size_bytes: 2048,
          tenant_id: "tenant-northstar",
          title: "Missing Owner Spec",
          trashed_at: "2026-12-21T09:00:00Z",
        } as never,
      ],
      logical_size_bytes: 3072,
      page: null as never,
      snapshot_token: "snap-1",
      total_count: 2,
      total_size_bytes: 3072,
    }));

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LibraryTrashDrawer
            client={runtime.client}
            onClose={() => {}}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Orphaned Draft")).toBeVisible();
    expect(within(drawer).getByText("Missing Owner Spec")).toBeVisible();
    expect(within(drawer).getAllByText("Unknown member")).toHaveLength(2);
    expect(within(drawer).queryByText("Loading Trash…")).toBeNull();
  });

  it("renders empty Trash drawer cleanly when items and page are null (#2547)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", () => ({
      items: null as never,
      logical_size_bytes: 0,
      page: null as never,
      snapshot_token: "",
      total_count: 0,
      total_size_bytes: 0,
    }));

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LibraryTrashDrawer
            client={runtime.client}
            onClose={() => {}}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Trash is empty")).toBeVisible();
    expect(within(drawer).queryByText("Loading Trash…")).toBeNull();
  });

  it("renders LibraryWeekPage cleanly when /v0/library/documents returns items: null and page: null (#2547)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: null as never,
      page: null as never,
    }));

    const router = createMemoryRouter(
      [{ element: <LibraryWeekPage />, path: "/t/:tenantId/library/changed" }],
      { initialEntries: ["/t/tenant-northstar/library/changed"] },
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
      await screen.findByText("The library was quiet this week."),
    ).toBeVisible();
    expect(screen.queryByText("Loading the library…")).toBeNull();
  });

  it("filters ownerless documents in visibleLibraryDocuments without throwing (#2547)", () => {
    const result = visibleLibraryDocuments(
      [
        {
          capabilities: {
            comment: true,
            delete: true,
            duplicate: true,
            export: true,
            manage: true,
            read: true,
            use_as_context: true,
            write: true,
          },
          created_at: "2026-12-20T00:00:00Z",
          format: "markdown",
          id: "doc-ownerless",
          kind: "native",
          owner: null as never,
          representation_format: "markdown",
          source: "ordinary_upload",
          tenant_id: "tenant-northstar",
          title: "Quarterly Plan",
          updated_at: "2026-12-20T00:00:00Z",
        } as never,
      ],
      { query: "quarterly", sortBy: "updated" },
    );
    expect(result.map((doc) => doc.id)).toEqual(["doc-ownerless"]);
  });

  it("handles optimistic gallery hide when rooms is null and page is null (#2547)", async () => {
    const runtime = createTestTeamHubRuntime();
    let hidden = false;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      hidden_count: hidden ? 1 : 0,
      items: hidden
        ? (null as never)
        : [
            null as never,
            {
              author: {
                display_name: "Linger",
                id: "agent-1",
                kind: "agent",
                tenant_id: "tenant-northstar",
              },
              created_at: "2026-12-25T10:00:00Z",
              document_id: "doc-1",
              document_version_id: "ver-null-room",
              filename: "diagram.png",
              image_height: 480,
              image_width: 640,
              media_type: "image/png",
              message_id: "msg-1",
              origin: "generated",
              room_id: "room-1",
              room_name: "Design Room",
              sha256: "a".repeat(64),
              size_bytes: 1024,
            },
          ],
      page: null as never,
      rooms: null as never,
      total_count: hidden ? 0 : 1,
    }));
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      () => {
        hidden = true;
        return undefined;
      },
    );

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const hideBtn = await screen.findByTestId("gallery-card-hide");
    fireEvent.click(hideBtn);
    await waitFor(() => {
      expect(screen.getByTestId("gallery-empty-state")).toBeVisible();
    });
  });
});
