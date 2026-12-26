import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import { UnifiedDocumentPage } from "@/features/rooms/documents/room-document-surface";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

describe("UnifiedDocumentHeader Wiki timeline visibility", () => {
  it("renders WikiLivingActions Evolution timeline when capabilities.read is true even when capabilities.export is false", async () => {
    const runtime = createTestTeamHubRuntime();
    const documentId = "doc-wiki-header-vis";
    const v1 = {
      id: "ver-header-1",
      document_id: documentId,
      version_number: 1,
      filename: "architecture.md",
      representation_format: "markdown",
      media_type: "text/markdown",
      size_bytes: 64,
      sha256: "1".repeat(64),
      source: "wiki_page" as const,
      created_at: "2026-12-24T10:00:00Z",
      created_by: {
        id: "actor-human-1",
        tenant_id: "tenant-northstar",
        kind: "human" as const,
        display_name: "Alice",
      },
    };
    const v2 = {
      ...v1,
      id: "ver-header-2",
      version_number: 2,
      sha256: "2".repeat(64),
      source_invocation_id: "wiki_rollback_v1",
      created_at: "2026-12-25T10:00:00Z",
    };

    const wikiDoc = {
      id: documentId,
      tenant_id: "tenant-northstar",
      title: "Architecture.md",
      format: "markdown",
      representation_format: "markdown",
      status: "active" as const,
      draft_capability: "read" as const,
      can_edit_native_content: false,
      owner: {
        id: "actor-agent-anotherme",
        tenant_id: "tenant-northstar",
        kind: "agent" as const,
        display_name: "Another Me",
      },
      creator: {
        id: "actor-agent-anotherme",
        tenant_id: "tenant-northstar",
        kind: "agent" as const,
        display_name: "Another Me",
      },
      current_version: {
        id: v2.id,
        version_number: v2.version_number,
        sha256: v2.sha256,
      },
      from: [
        {
          binding_kind: "wiki_page" as const,
          context_id: "wiki-personal-1",
          label: "Personal Wiki",
          page_key: "architecture.md",
        },
      ],
      capabilities: {
        read: true,
        write: false,
        manage: false,
        delete: false,
        duplicate: false,
        export: false,
        comment: false,
        use_as_context: false,
      },
      created_at: v1.created_at,
      updated_at: v2.created_at,
    };

    runtime.server.on("POST", "/v0/documents/{documentId}/open", () => ({
      document: wikiDoc,
      current_version: v2,
    }));
    runtime.server.on("GET", "/v0/documents/{documentId}", () => wikiDoc);
    runtime.server.on("GET", "/v0/documents/{documentId}/versions", () => ({
      items: [v2, v1],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      ({ params }) =>
        new Response(
          params.documentVersionId === v1.id
            ? "# Architecture\n\nVersion one."
            : "# Architecture\n\nVersion two.",
          { headers: { "content-type": "text/markdown; charset=utf-8" } },
        ),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({
        items: [wikiDoc],
        page: { has_more: false },
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/tenant-northstar/documents/${documentId}`]}
          >
            <Routes>
              <Route
                element={<UnifiedDocumentPage />}
                path="/t/:tenantId/documents/:documentId"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const timelineButton = await screen.findByRole("button", {
      name: "Version history",
    });
    expect(timelineButton).toBeVisible();
    // Export overflow menu stays gated on capabilities.export=false.
    expect(screen.queryByRole("button", { name: "Send to room" })).toBeNull();

    fireEvent.click(timelineButton);
    expect(
      await screen.findByRole("heading", { name: "Evolution timeline" }),
    ).toBeVisible();
    expect(await screen.findByText("Restored from v1")).toBeVisible();
    expect(
      await screen.findByRole("button", { name: "Restore this version" }),
    ).toBeVisible();
  });
});
