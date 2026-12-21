import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentPlacementNode } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SharedDocumentsTree } from "./shared-documents-tree";

describe("SharedDocumentsTree", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.sessionStorage.setItem(
      "linger:library-shared-collapsed:v2:tenant-northstar",
      "false",
    );
  });

  it("requires explicit confirmation before deleting a shared folder", async () => {
    const runtime = createTestTeamHubRuntime();
    let items: TeamHubDocumentPlacementNode[] = [
      {
        created_at: "2026-08-26T10:00:00.000Z",
        id: "shared-folder-1",
        name: "Partner Docs",
        node_kind: "folder",
        sort_key: "shared-folder-1",
        updated_at: "2026-08-26T10:00:00.000Z",
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
      () => ({
        deletable_document_count: 0,
        document_count: 0,
        folder_count: 0,
        total_size_bytes: 0,
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      ({ params }) => {
        items = items.filter((item) => item.id !== params.folderId);
        return undefined;
      },
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <SharedDocumentsTree tenantId="tenant-northstar" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("treeitem", { name: "Partner Docs" }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Actions for shared folder Partner Docs",
      }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog", { name: "Delete folder" });
    expect(dialog).toHaveTextContent("Partner Docs");
    expect(
      runtime.server.requestsTo(
        "DELETE",
        "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      ),
    ).toHaveLength(0);

    // Cancel aborts deletion.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Delete folder" })).toBeNull();
    expect(
      runtime.server.requestsTo(
        "DELETE",
        "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      ),
    ).toHaveLength(0);

    // Confirm executes deletion and removes the folder.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Actions for shared folder Partner Docs",
      }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Delete folder",
    });
    const confirmDeleteButton = within(confirmDialog).getByRole("button", {
      name: "Delete folder",
    });
    await waitFor(() => expect(confirmDeleteButton).not.toBeDisabled());
    fireEvent.click(confirmDeleteButton);

    await waitFor(() =>
      expect(
        runtime.server.requestsTo(
          "DELETE",
          "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
        ),
      ).toHaveLength(1),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("treeitem", { name: "Partner Docs" }),
      ).toBeNull(),
    );
  });

  it("separates subtree expansion on the chevron from Shared with me view navigation", () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: [] }),
    );

    render(
      <MemoryRouter initialEntries={["/t/tenant-northstar/library?tab=shared"]}>
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <SharedDocumentsTree tenantId="tenant-northstar" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const link = screen.getByRole("link", { name: "Shared with me" });
    expect(link).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library?tab=shared",
    );
    expect(link).toHaveAttribute("aria-current", "page");
    expect(link).toHaveClass("bg-app-selected", "text-app-ink");

    const toggle = screen.getByRole("button", {
      name: "Collapse Shared with me",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(
      screen.getByRole("button", { name: "Expand Shared with me" }),
    ).toHaveAttribute("aria-expanded", "false");
  });
});
