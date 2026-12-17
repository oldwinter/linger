import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { RoomNavigation } from "./room-navigation";
import { navigationFixture } from "./room-navigation.fixtures";

describe("RoomNavigation null document.from safety (#1732)", () => {
  afterEach(() => {
    cleanup();
  });

  it("survives document.from containing null entries on document routes", async () => {
    const fixture = await navigationFixture();
    fixture.runtime.server.on("GET", "/v0/documents/{documentId}", () => ({
      can_edit_native_content: false,
      capabilities: {
        comment: true,
        delete: false,
        duplicate: false,
        export: false,
        manage: false,
        read: true,
        use_as_context: true,
        write: false,
      },
      created_at: "2026-12-16T00:00:00Z",
      creator: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: fixture.tenant.id,
      },
      current_version: null,
      draft_capability: "none",
      format: "markdown",
      from: [
        null,
        {
          binding_kind: "wiki_page",
          context_id: "wiki-1",
          page_key: "projects/alpha.md",
        },
      ],
      id: "doc-null-from",
      owner: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: fixture.tenant.id,
      },
      representation_format: "markdown",
      status: "active",
      tenant_id: fixture.tenant.id,
      title: "Alpha",
      updated_at: "2026-12-16T00:00:00Z",
    }));

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={fixture.runtime}>
          <MemoryRouter
            initialEntries={[`/t/${fixture.tenant.id}/documents/doc-null-from`]}
          >
            <Routes>
              <Route
                element={
                  <RoomNavigation
                    accountId="account-owner"
                    mobileOpen={false}
                    onCloseMobile={() => {}}
                    onCreateRoom={() => {}}
                    rooms={fixture.rooms}
                    tenant={fixture.tenant}
                    username="owner"
                  />
                }
                path="/t/:tenantId/documents/:documentId"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const wikiLink = await screen.findByRole("link", { name: "Wiki" });
    await waitFor(() =>
      expect(wikiLink).toHaveAttribute("aria-current", "page"),
    );
  });
});
