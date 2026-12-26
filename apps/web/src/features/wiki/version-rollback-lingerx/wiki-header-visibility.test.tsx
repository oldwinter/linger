import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import { UnifiedDocumentPage } from "@/features/rooms/documents/room-document-surface";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

function setupWikiPageHarness(options: {
  canRollbackWikiVersion?: boolean;
  documentId: string;
  exportCapability?: boolean;
  status?: "active" | "trashed";
}) {
  const runtime = createTestTeamHubRuntime();
  const { documentId } = options;
  const v1 = {
    id: `${documentId}-ver-1`,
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
    id: `${documentId}-ver-2`,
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
    status: options.status ?? ("active" as const),
    draft_capability: "read" as const,
    can_edit_native_content: false,
    ...(options.canRollbackWikiVersion !== undefined
      ? { can_rollback_wiki_version: options.canRollbackWikiVersion }
      : {}),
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
      export: options.exportCapability ?? false,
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

  return { runtime };
}

describe("UnifiedDocumentHeader Wiki timeline visibility & restore gating", () => {
  it("exposes Evolution timeline and Restore for active personal wiki owner even when capabilities.export is false", async () => {
    setupWikiPageHarness({
      documentId: "doc-wiki-header-owner",
      canRollbackWikiVersion: true,
      exportCapability: false,
      status: "active",
    });

    const timelineButton = await screen.findByRole("button", {
      name: "Version history",
    });
    expect(timelineButton).toBeVisible();
    // Export overflow actions stay independently gated on capabilities.export=false.
    expect(screen.queryByRole("button", { name: "Send to room" })).toBeNull();

    fireEvent.click(timelineButton);
    expect(
      await screen.findByRole("heading", { name: "Evolution timeline" }),
    ).toBeVisible();
    expect(await screen.findByText("Restored from v1")).toBeVisible();
    expect(
      await screen.findByRole("button", { name: "Restore this version" }),
    ).toBeEnabled();
  });

  it("keeps Evolution timeline visible for read-only non-owner viewer while hiding Restore buttons", async () => {
    setupWikiPageHarness({
      documentId: "doc-wiki-header-viewer",
      canRollbackWikiVersion: false,
      exportCapability: false,
      status: "active",
    });

    const timelineButton = await screen.findByRole("button", {
      name: "Version history",
    });
    expect(timelineButton).toBeVisible();

    fireEvent.click(timelineButton);
    expect(
      await screen.findByRole("heading", { name: "Evolution timeline" }),
    ).toBeVisible();
    expect(await screen.findByText("Restored from v1")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Restore this version" }),
    ).toBeNull();
  });

  it("fails closed and hides Restore when can_rollback_wiki_version is omitted or document is trashed", async () => {
    setupWikiPageHarness({
      documentId: "doc-wiki-header-trashed",
      canRollbackWikiVersion: true,
      exportCapability: false,
      status: "trashed",
    });

    const timelineButton = await screen.findByRole("button", {
      name: "Version history",
    });
    fireEvent.click(timelineButton);
    expect(
      await screen.findByRole("heading", { name: "Evolution timeline" }),
    ).toBeVisible();
    expect(await screen.findByText("Restored from v1")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Restore this version" }),
    ).toBeNull();
  });
});
