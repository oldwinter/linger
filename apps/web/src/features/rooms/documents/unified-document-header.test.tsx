import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubDocumentPlacementNode,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { UnifiedDocumentPageHeader } from "./unified-document-header";
import type { UnifiedDocumentPageModel } from "./use-unified-document-page-model";

const owner = {
  display_name: "Jenny Bin",
  id: "actor-jenny",
  kind: "human" as const,
  tenant_id: "tenant-northstar",
};

function baseDocument(
  overrides: Partial<TeamHubDocument> = {},
): TeamHubDocument {
  return {
    can_edit_native_content: true,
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
    created_at: "2026-10-01T09:00:00Z",
    creator: owner,
    current_version: null,
    draft_capability: "write",
    format: "blocknote",
    from: [],
    id: "doc-1",
    owner,
    representation_format: "markdown",
    status: "active",
    tenant_id: "tenant-northstar",
    title: "launch-plan",
    updated_at: "2026-10-01T09:00:00Z",
    ...overrides,
  };
}

function renderHeader(
  document: TeamHubDocument,
  isWikiPage = false,
  options?: {
    isSharedDocument?: boolean;
    sharedTreeItems?: TeamHubDocumentPlacementNode[];
    treeItems?: TeamHubDocumentPlacementNode[];
  },
) {
  const runtime = createTestTeamHubRuntime();
  const model = {
    actor: undefined,
    canvasSent: false,
    canvasTarget: undefined,
    client: runtime.client,
    commentsOpen: false,
    document,
    documentId: document.id,
    duplicateDocument: vi.fn(),
    duplicatePending: false,
    exportDocument: vi.fn(),
    exportPending: false,
    isEditing: false,
    isSharedDocument: options?.isSharedDocument ?? false,
    resyncSession: vi.fn(),
    roomId: undefined,
    session: null,
    setCommentsOpen: vi.fn(),
    setHeadings: vi.fn(),
    setHistoryOpen: vi.fn(),
    setIsEditing: vi.fn(),
    setShareOpen: vi.fn(),
    setTocOpen: vi.fn(),
    setTrashConfirmOpen: vi.fn(),
    setTreeOpen: vi.fn(),
    sharedTree: { data: { items: options?.sharedTreeItems ?? [] } },
    sidebar: false,
    tenantId: "tenant-northstar",
    tocOpen: false,
    tree: { data: { items: options?.treeItems ?? [] } },
    treeOpen: false,
  } as unknown as UnifiedDocumentPageModel;

  const router = createMemoryRouter(
    [
      {
        element: (
          <UnifiedDocumentPageHeader
            documentContentRef={createRef<HTMLDivElement>()}
            isWikiPage={isWikiPage}
            model={model}
          />
        ),
        path: "/",
      },
    ],
    { initialEntries: ["/"] },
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

describe("UnifiedDocumentPageHeader Mark this moment gating", () => {
  it("shows Mark this moment for writable native collaborative documents", () => {
    renderHeader(baseDocument());
    expect(
      screen.getByRole("link", { name: "Mark this moment" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/documents/doc-1/mark");
  });

  it("hides Mark this moment for uploaded non-native files even when writable", () => {
    renderHeader(
      baseDocument({
        can_edit_native_content: false,
        draft_capability: "none",
        format: "binary",
        representation_format: "binary",
        title: "deck.pdf",
      }),
    );
    expect(screen.queryByRole("link", { name: "Mark this moment" })).toBeNull();
  });

  it("hides Mark this moment for HTML documents, read-only drafts, and Wiki pages", () => {
    const htmlView = renderHeader(
      baseDocument({
        can_edit_native_content: false,
        draft_capability: "none",
        representation_format: "html",
      }),
    );
    expect(screen.queryByRole("link", { name: "Mark this moment" })).toBeNull();
    void htmlView;
  });

  it("hides Mark this moment on Wiki pages", () => {
    renderHeader(baseDocument(), true);
    expect(screen.queryByRole("link", { name: "Mark this moment" })).toBeNull();
  });

  it("hides Mark this moment when draft capability is read-only", () => {
    renderHeader(baseDocument({ draft_capability: "read" }));
    expect(screen.queryByRole("link", { name: "Mark this moment" })).toBeNull();
  });

  it("renders clickable breadcrumb links for personal and shared ancestor folders", () => {
    const doc = baseDocument({ id: "doc-nested", title: "spec.md" });
    const personalTree = [
      {
        created_at: "2026-10-01T09:00:00Z",
        id: "folder-eng",
        name: "Engineering",
        node_kind: "folder",
        sort_key: "folder-eng",
        updated_at: "2026-10-01T09:00:00Z",
      },
      {
        created_at: "2026-10-01T09:00:00Z",
        document: doc,
        document_id: "doc-nested",
        id: "place-nested",
        node_kind: "document",
        parent_id: "folder-eng",
        sort_key: "doc-nested",
        updated_at: "2026-10-01T09:00:00Z",
      },
    ] as unknown as TeamHubDocumentPlacementNode[];

    renderHeader(doc, false, { treeItems: personalTree });
    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(nav).getByRole("link", { name: "Owned by Me" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library");
    expect(
      within(nav).getByRole("link", { name: "Engineering" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library?folder=folder-eng");
    expect(within(nav).getByText("spec.md")).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("links shared document breadcrumbs to the shared Library tab and folder", () => {
    const doc = baseDocument({ id: "doc-shared", title: "roadmap.md" });
    const sharedTree = [
      {
        created_at: "2026-10-01T09:00:00Z",
        id: "shared-folder-1",
        name: "Q4 Planning",
        node_kind: "folder",
        sort_key: "shared-folder-1",
        updated_at: "2026-10-01T09:00:00Z",
      },
      {
        created_at: "2026-10-01T09:00:00Z",
        document: doc,
        document_id: "doc-shared",
        id: "place-shared",
        node_kind: "document",
        parent_id: "shared-folder-1",
        sort_key: "doc-shared",
        updated_at: "2026-10-01T09:00:00Z",
      },
    ] as unknown as TeamHubDocumentPlacementNode[];

    renderHeader(doc, false, {
      isSharedDocument: true,
      sharedTreeItems: sharedTree,
    });
    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(nav).getByRole("link", { name: "Shared with me" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library?tab=shared");
    expect(
      within(nav).getByRole("link", { name: "Q4 Planning" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library?tab=shared&folder=shared-folder-1",
    );
  });

  it("slims non-Wiki mobile document headers to one compact row by tucking Comments and Table of contents into More actions", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        addEventListener: () => undefined,
        addListener: () => undefined,
        dispatchEvent: () => false,
        matches: query.includes("639.98px"),
        media: query,
        onchange: null,
        removeEventListener: () => undefined,
        removeListener: () => undefined,
      })),
      writable: true,
    });
    try {
      renderHeader(baseDocument({ title: "mobile-spec.md" }));
      const header = document.querySelector("header.room-document-header");
      expect(header).toHaveAttribute("data-compact-mobile", "true");
      // Standalone Comments, Table of contents, and Mark this moment links stay tucked on mobile.
      expect(screen.queryByRole("button", { name: "Comments" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Table of contents" }),
      ).toBeNull();
      expect(
        screen.queryByRole("link", { name: "Mark this moment" }),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: "More Document actions" }),
      ).toBeVisible();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
        writable: true,
      });
    }
  });
});
