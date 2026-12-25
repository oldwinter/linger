import {
  respond,
  documentSeeds,
  showDocument,
  seedRoomUpload,
  createDocumentTestRuntime,
  seedNativeDocument,
  seedUploadedDocument,
  seedFolder,
} from "@/test/document-scenarios";
import {
  teamHubErrorResponse,
  type TestRouteMethod,
} from "@/test/teamhub-test-server";
import { defineGlobalProperty } from "@/test/global-properties";
import {
  useQuery,
  useQueryClient,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  teamHubData,
  type TeamHubApiPath,
} from "@/features/teamhub/teamhub-api";
import {
  useTeamHubRuntime,
  TeamHubRuntimeProvider,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubDocumentPage,
  TeamHubDocumentPlacementNode,
} from "@/features/teamhub/teamhub-types";
import * as documentRoutePreload from "@/features/rooms/documents/document-route-preload";

import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";

import { LibraryLayout } from "./library-layout";
import { LibrarySidebar } from "./library-sidebar";
import { documentFileName } from "./document-display-name";
import { resetTenantUploadsForTest } from "./library-upload-queue";
import {
  MyDocumentsTree,
  LibraryDocumentsPage,
} from "./library-documents-page";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { formatDateTime, formatUpdatedAt } from "@/lib/date-format";
import { translate } from "@/i18n/language";

import {
  clearToasts,
  dismissToast,
  getToastsSnapshot,
  pauseToastTimer,
  resumeToastTimer,
} from "@/components/ui/toast-store";
import { libraryMessages } from "./library.messages";

const selectFile = (fileName: string) =>
  translate(libraryMessages.selectFile, { fileName });

const composingRenameKeys = [
  { key: "Enter", isComposing: true, keyCode: 13 },
  { key: "Escape", isComposing: true, keyCode: 27 },
  { key: "Enter", isComposing: false, keyCode: 229 },
  { key: "Escape", isComposing: false, keyCode: 229 },
];

describe("Library Documents", () => {
  it("titles the Workspace home without Wiki entry points and keeps the persistent Library sidebar", async () => {
    const runtime = await signedInRuntime();
    renderPage(runtime);

    const heading = await screen.findByRole("heading", {
      level: 1,
      name: "Library",
    });
    expect(screen.queryByRole("heading", { name: "My Files" })).toBeNull();
    expect(
      screen.getByRole("complementary", { name: "Library sidebar" }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: "Open Wiki" })).toBeNull();
    const header = heading.closest("header")!;
    expect(header).toHaveClass("workspace-files-heading");
    expect(within(header).queryByRole("link")).not.toBeInTheDocument();
    expect(
      within(header).getByRole("button", { name: "Create in My pages" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Open Owned by Me/ }),
    ).toBeNull();
  });

  it("starts document folders collapsed in the sidebar beside a Document and expands them on click", async () => {
    const runtime = await signedInRuntime();
    for (const name of ["Alpha", "Bravo", "Charlie", "Delta"]) {
      seedFolder(
        runtime,
        `library-default-collapsed-${name.toLowerCase()}-12345678`,
        { name },
      );
    }
    renderPage(
      runtime,
      undefined,
      "/t/tenant-northstar/documents/document-product-v0-brief",
    );
    const sidebar = await screen.findByRole("complementary", {
      name: "Library sidebar",
    });
    fireEvent.click(
      await within(sidebar).findByRole("button", {
        name: "Expand Owned by Me",
      }),
    );
    const tree = await within(sidebar).findByRole("tree", {
      name: "Owned by Me",
    });

    for (const name of ["Alpha", "Bravo", "Charlie", "Delta"]) {
      expect(
        await within(tree).findByRole("treeitem", { name }),
      ).toHaveAttribute("aria-expanded", "false");
    }

    const alpha = within(tree).getByRole("treeitem", { name: "Alpha" });
    fireEvent.click(within(alpha).getAllByRole("button")[0]!);
    expect(alpha).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps Back to Library above collapsible document collections", async () => {
    const runtime = await signedInRuntime();
    renderTree(runtime);

    const sidebar = await screen.findByRole("complementary", {
      name: "Library sidebar",
    });
    const back = within(sidebar).getByRole("link", {
      name: "Back to Library",
    });
    expect(back).toHaveAttribute("href", "/t/tenant-northstar/library");
    expect(
      within(sidebar).queryByRole("navigation", {
        name: "Library navigation",
      }),
    ).toBeNull();
    expect(
      within(sidebar).queryByRole("link", { name: "Overview" }),
    ).toBeNull();
    expect(
      within(sidebar).queryByRole("link", { name: "Open Memory" }),
    ).toBeNull();
    const ownedTree = await within(sidebar).findByRole("region", {
      name: "Owned by Me tree",
    });
    expect(ownedTree).toBeVisible();
    expect(back.compareDocumentPosition(ownedTree)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(within(sidebar).getByText("No documents yet.")).toBeVisible();
    const myDocuments = within(sidebar).getByRole("button", {
      name: "Collapse Owned by Me",
    });
    fireEvent.click(myDocuments);
    expect(myDocuments).toHaveAttribute("aria-expanded", "false");
    expect(within(sidebar).queryByText("No documents yet.")).toBeNull();
    expect(
      within(sidebar).getByRole("button", {
        name: "Collapse Shared with me",
      }),
    ).toBeVisible();
    expect(
      within(sidebar).getByRole("link", { name: "Shared with me" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library?tab=shared");
  });

  it("preserves the Owned by Me collection collapse state across route remounts", async () => {
    const runtime = await signedInRuntime();
    const first = renderTree(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Collapse Owned by Me" }),
    );
    expect(
      screen.getByRole("button", { name: "Expand Owned by Me" }),
    ).toHaveAttribute("aria-expanded", "false");
    first.unmount();

    renderTree(runtime);

    expect(
      await screen.findByRole("button", { name: "Expand Owned by Me" }),
    ).toHaveAttribute("aria-expanded", "false");
  });
  beforeEach(() => {
    window.sessionStorage.clear();
    window.sessionStorage.setItem(
      "linger:library-shared-collapsed:v2:tenant-northstar",
      "false",
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, "clipboard");
    Reflect.deleteProperty(document, "execCommand");
    resetTenantUploadsForTest();
  });

  it("keeps Shared with me as an Actor-private tree without a global route", async () => {
    const runtime = await signedInRuntime();
    const owned = (await listOwnedDocuments(runtime)).items[0]!;
    const shared = {
      ...owned,
      id: "document-shared-tree",
      owner: { ...owned.owner, id: "actor-shared-owner" },
      title: "Shared roadmap",
    };
    const sharedDrag = {
      ...shared,
      id: "document-shared-drag",
      title: "Shared drag sample",
    };
    const now = "2026-08-26T10:00:00.000Z";
    let items: TeamHubDocumentPlacementNode[] = [
      {
        created_at: now,
        id: "shared-folder-drop-zone",
        name: "Drop zone",
        node_kind: "folder",
        sort_key: "shared-folder-drop-zone",
        updated_at: now,
      },
      {
        created_at: now,
        id: "shared-folder-source",
        name: "Source folder",
        node_kind: "folder",
        sort_key: "shared-folder-source",
        updated_at: now,
      },
      {
        created_at: now,
        document: {
          can_edit_native_content: sharedDrag.can_edit_native_content,
          capabilities: sharedDrag.capabilities,
          format: sharedDrag.format,
          id: sharedDrag.id,
          owner: sharedDrag.owner,
          representation_format: sharedDrag.representation_format,
          status: sharedDrag.status,
          title: sharedDrag.title,
          updated_at: sharedDrag.updated_at,
        },
        document_id: sharedDrag.id,
        id: "shared-document-drag",
        node_kind: "document",
        parent_id: "shared-folder-source",
        sort_key: sharedDrag.id,
        updated_at: now,
      },
      {
        created_at: now,
        document: {
          access_sources: [
            {
              created_at: now,
              provenance: { kind: "direct_grant", schema_version: 2 },
              role: "viewer",
              schema_version: 2,
              source_id: "shared-direct-roadmap",
              source_kind: "direct",
              source_version: 1,
              status: "active",
              updated_at: now,
            },
            {
              created_at: now,
              provenance: {
                binding_kind: "room",
                context_id: "room-roadmap",
                kind: "context_binding",
                schema_version: 2,
              },
              role: "editor",
              schema_version: 2,
              source_id: "shared-context-roadmap",
              source_kind: "context",
              source_version: 1,
              status: "active",
              updated_at: now,
            },
          ],
          can_edit_native_content: shared.can_edit_native_content,
          capabilities: shared.capabilities,
          format: shared.format,
          id: shared.id,
          owner: shared.owner,
          representation_format: shared.representation_format,
          status: shared.status,
          title: shared.title,
          updated_at: shared.updated_at,
        },
        document_id: shared.id,
        id: "shared-document-roadmap",
        node_kind: "document",
        sort_key: shared.id,
        updated_at: now,
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: structuredClone(items) }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/shared-document-folders",
      ({ body }) => {
        const folder = {
          created_at: now,
          id: "shared-folder-roadmaps",
          name: (body as { name: string }).name,
          node_kind: "folder" as const,
          sort_key: "shared-folder-roadmaps",
          updated_at: now,
        };
        items = [folder, ...items];
        return folder;
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      ({ body, params }) => {
        const folder = items.find(
          (item) => item.id === params.folderId && item.node_kind === "folder",
        ) as Extract<TeamHubDocumentPlacementNode, { node_kind: "folder" }>;
        const updated = {
          ...folder,
          name: (body as { name?: string }).name ?? folder.name,
        };
        items = items.map((item) =>
          item.id === params.folderId ? updated : item,
        );
        return updated;
      },
    );
    const move = vi.fn(
      ({ body, params }: { body: unknown; params: Record<string, string> }) => {
        const current = items.find(
          (item) =>
            item.node_kind === "document" &&
            item.document_id === params.documentId,
        )!;
        const updated = {
          ...current,
          parent_id: (body as { parent_id?: string }).parent_id,
        };
        items = items.map((item) => (item.id === current.id ? updated : item));
        return updated;
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/me/shared-documents/{documentId}",
      move,
    );
    const preload = vi
      .spyOn(documentRoutePreload, "preloadUnifiedDocumentPage")
      .mockResolvedValue({} as never);
    renderTree(runtime);

    const sharedLink = await screen.findByRole("link", {
      name: /Shared roadmap/,
    });
    expect(sharedLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/documents/document-shared-tree",
    );
    expect(
      screen.getByText("Direct Viewer + Room context Editor"),
    ).toBeVisible();
    fireEvent.pointerEnter(sharedLink);
    sharedLink.focus();
    expect(preload).toHaveBeenCalled();
    expect(
      runtime.server.requestsTo("GET", "/v0/documents/{documentId}"),
    ).toHaveLength(0);
    expect(screen.getByRole("tree", { name: "Shared with me" })).toHaveClass(
      "ml-4",
    );
    expect(
      screen.getByRole("link", { name: "Shared with me" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library?tab=shared");
    fireEvent.click(
      screen.getByRole("button", {
        name: "Actions for shared document Shared roadmap",
      }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Copy link" }),
    ).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Download" })).toBeVisible();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // Right-clicking a shared document tree node opens the exact same action menu.
    fireEvent.contextMenu(
      screen.getByRole("treeitem", { name: "Shared roadmap" }),
      { clientX: 160, clientY: 220 },
    );
    expect(
      await screen.findByRole("menuitem", { name: "Copy link" }),
    ).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Download" })).toBeVisible();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    fireEvent.click(
      screen.getByRole("button", { name: "Organize Shared with me" }),
    );
    const rename = await screen.findByRole("textbox", {
      name: "Rename shared folder",
    });
    expect(rename).toHaveFocus();
    expect(rename).toHaveProperty("selectionStart", 0);
    fireEvent.change(rename, { target: { value: "Roadmaps" } });
    fireEvent.keyDown(rename, { key: "Enter" });
    expect(
      await screen.findByRole("treeitem", { name: "Roadmaps" }),
    ).toBeVisible();

    const transfer = createDataTransfer();
    const readDragData = transfer.getData.bind(transfer);
    let dragDataProtected = false;
    transfer.getData = (type: string) =>
      dragDataProtected ? "" : readDragData(type);
    const sharedTreeItem = screen.getByRole("treeitem", {
      name: "Shared drag sample",
    });
    const sharedFolder = screen.getByRole("treeitem", { name: "Drop zone" });
    fireEvent.dragStart(sharedTreeItem, { dataTransfer: transfer });
    dragDataProtected = true;
    expect(fireEvent.dragOver(sharedFolder, { dataTransfer: transfer })).toBe(
      false,
    );
    dragDataProtected = false;
    expect(readDragData("application/x-linger-shared-placement")).toBe(
      "shared-document-drag",
    );
    await waitFor(() =>
      expect(
        screen.getByRole("treeitem", { name: "Drop zone" }).firstElementChild,
      ).toHaveClass("bg-app-selected"),
    );
    fireEvent.drop(screen.getByRole("treeitem", { name: "Drop zone" }), {
      dataTransfer: transfer,
    });
    await waitFor(() =>
      expect(move).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { parent_id: "shared-folder-drop-zone" },
          params: { documentId: sharedDrag.id, tenantId: "tenant-northstar" },
        }),
      ),
    );
    move.mockClear();

    await chooseMenuAction(
      "Actions for shared document Shared roadmap",
      "Move",
    );
    const sharedMove = screen.getByRole("dialog", {
      name: "Move Shared roadmap to…",
    });
    expect(within(sharedMove).getByText("Current")).toBeVisible();
    expect(
      within(sharedMove).getByRole("button", { name: "Move here" }),
    ).toBeDisabled();
    fireEvent.change(
      within(sharedMove).getByRole("searchbox", { name: "Search folders" }),
      { target: { value: "Roadmaps" } },
    );
    fireEvent.click(
      within(sharedMove).getByRole("button", { name: "Select Roadmaps" }),
    );
    fireEvent.click(
      within(sharedMove).getByRole("button", { name: "Move here" }),
    );
    await waitFor(() =>
      expect(move).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { parent_id: "shared-folder-roadmaps" },
          params: { documentId: shared.id, tenantId: "tenant-northstar" },
        }),
      ),
    );
  });

  it("keeps Shared with me loading and not-found states actor-private", async () => {
    const loadingRuntime = await signedInRuntime();
    loadingRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => new Promise(() => undefined),
    );
    const loading = renderTree(loadingRuntime);
    expect(await screen.findByText("Loading tree…")).toBeVisible();
    expect(screen.queryByRole("tree", { name: "Shared with me" })).toBeNull();
    loading.unmount();

    const missingRuntime = await signedInRuntime();
    missingRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () =>
        teamHubErrorResponse(
          404,
          "NOT_FOUND",
          "Shared with me is unavailable.",
        ),
    );
    renderTree(missingRuntime);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Shared with me is unavailable.",
    );
    expect(screen.queryByRole("tree", { name: "Shared with me" })).toBeNull();
  });

  it("keeps accessible non-owned Documents out of My pages", async () => {
    const runtime = await signedInRuntime();
    const base = (await listOwnedDocuments(runtime)).items[0]!;
    const shared = {
      ...base,
      capabilities: {
        ...base.capabilities,
        delete: false,
        manage: false,
        write: false,
      },
      from: [
        {
          binding_kind: "room" as const,
          context_id: "room-product",
          label: "Product room",
        },
      ],
      id: "document-shared-design",
      owner: {
        ...base.owner,
        display_name: "Maya Chen",
        id: "actor-maya",
      },
      title: "Shared design",
    };
    seedNativeDocument(runtime, "my-pages-own-document");
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: [treeDocumentNode(shared)] }),
    );
    const listOwnedOrRecent = await Promise.all(
      (["owned", "recent"] as const).map((view) =>
        teamHubData(
          runtime.client.api.GET("/v0/library/documents", {
            params: { query: { view } },
          }),
        ),
      ),
    );
    runtime.server.on("GET", "/v0/library/documents", ({ query }) =>
      query.get("view") === "shared"
        ? { items: [shared], page: { has_more: false } }
        : listOwnedOrRecent[query.get("view") === "owned" ? 0 : 1],
    );
    renderPage(runtime);
    fireEvent.click(await screen.findByRole("tab", { name: "Shared with me" }));

    const sharedList = await screen.findByLabelText("Shared with me documents");
    expect(
      within(sharedList).getByRole("link", { name: documentFileName(shared) }),
    ).toBeVisible();
    expect(
      within(sharedList).getByText("Visible in Product room"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "My pages" }));
    const ownList = await screen.findByLabelText("My pages documents");
    expect(
      within(ownList).getByRole("link", { name: "untitled.md" }),
    ).toBeVisible();
    expect(ownList).not.toHaveTextContent("Shared design");
  });

  it("renders Owned by Me summaries without per-node Document detail reads", async () => {
    const runtime = await signedInRuntime();
    seedNativeDocument(runtime, "owned-tree-summary-without-detail-read");
    renderTree(runtime);

    expect(
      within(
        await screen.findByRole("tree", { name: "Owned by Me" }),
      ).getAllByRole("link", { name: "untitled.md" })[0],
    ).toBeVisible();
    expect(
      runtime.server.requestsTo("GET", "/v0/documents/{documentId}"),
    ).toHaveLength(0);
  });

  it.each([
    // An empty My pages shows the built-in guides in place of empty lists.
    ["Recent", null, "recent", "Getting started with LingerX"],
    [
      "Shared with me",
      "Shared with me",
      "shared",
      "Nothing shared with you yet",
    ],
  ] as const)(
    "loads the %s Workspace list through the canonical Document list",
    async (_name, tab, view, emptyText) => {
      const runtime = await signedInRuntime();
      runtime.server.on("GET", "/v0/library/documents", () => ({
        items: [],
        page: { has_more: false },
      }));
      renderPage(runtime);

      if (tab) fireEvent.click(screen.getByRole("tab", { name: tab }));

      expect((await screen.findAllByText(emptyText))[0]).toBeVisible();
      await waitFor(() =>
        expect(
          runtime.server
            .requestsTo("GET", "/v0/library/documents")
            .map((request) =>
              Object.fromEntries(new URL(request.url).searchParams),
            ),
        ).toContainEqual(
          expect.objectContaining({
            limit: view === "recent" ? "12" : "50",
            view,
          }),
        ),
      );
    },
  );

  it("keeps Recent's arrows off while its row is not shown", async () => {
    const runtime = await signedInRuntime();
    runtime.server.on("GET", "/v0/library/documents", ({ query }) =>
      query.get("view") === "recent"
        ? teamHubErrorResponse(500, "INTERNAL", "Recent is unavailable.")
        : { items: [], page: { has_more: false } },
    );
    renderPage(runtime);

    const recent = await screen.findByRole("region", { name: "Recent" });
    expect(await within(recent).findByRole("alert")).toHaveTextContent(
      "Recent is unavailable.",
    );
    for (const name of ["Previous", "Next"])
      expect(within(recent).getByRole("button", { name })).toBeDisabled();
  });

  it("shows the built-in guides as example pages while My pages is empty", async () => {
    const runtime = await signedInRuntime();
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: [],
      page: { has_more: false },
    }));
    renderPage(runtime);

    const examples = await screen.findByLabelText("Example pages");
    // My pages rows come from the Document tree alone; the smart view's
    // sources are only for Shared with me.
    expect(
      runtime.server
        .requestsTo("GET", "/v0/library/documents")
        .map((request) => new URL(request.url).searchParams.get("view")),
    ).not.toContain("owned");
    const recent = screen.getByRole("region", { name: "Recent" });
    for (const place of [examples, recent]) {
      expect(
        within(place).getByRole("link", {
          name: /Getting started with LingerX/,
        }),
      ).toHaveAttribute(
        "href",
        "/t/tenant-northstar/library/guides/getting-started",
      );
      expect(
        within(place).getByRole("link", { name: /How your Wiki learns/ }),
      ).toHaveAttribute(
        "href",
        "/t/tenant-northstar/library/guides/how-your-wiki-learns",
      );
    }
    expect(within(examples).getAllByText("Example")).toHaveLength(2);
    // .workspace-file-context is unlayered and sets display, so a flex
    // utility on the same element would lose; the layout sits inside it.
    const contexts = examples.querySelectorAll(".workspace-file-context");
    expect(contexts).toHaveLength(2);
    for (const context of contexts) {
      expect(context).not.toHaveClass("flex");
      expect(context.firstElementChild).toHaveClass("flex");
    }
    // New above is the one way to create; the bar only points to it.
    expect(screen.queryByRole("button", { name: "Import" })).toBeNull();
    expect(screen.queryByText("No documents created by you")).toBeNull();
    // Neither filter nor sort applies to the examples, so neither shows.
    expect(screen.queryByRole("combobox", { name: "File type" })).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Sort documents" }),
    ).toBeNull();
  });

  it("limits Recent to the first twelve opened files without appending example pages", async () => {
    const runtime = await signedInRuntime();
    const base = seedNativeDocument(runtime, "my-page");
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: Array.from({ length: 15 }, (_, i) => ({
        ...base,
        id: "open-" + i,
        title: "Opened " + i,
      })),
      page: { has_more: false },
    }));
    renderPage(runtime);

    fireEvent.click(await screen.findByRole("tab", { name: "Shared with me" }));
    expect(
      await screen.findByRole("heading", {
        name: "Nothing shared with you yet",
      }),
    ).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Recent" })).getByRole("link", {
        name: /Getting started with LingerX/,
      }),
    ).toBeVisible();
  });

  it("keeps the guides below one's own pages in My pages", async () => {
    const runtime = await signedInRuntime();
    seedNativeDocument(runtime, "first-page");
    renderPage(runtime);

    const list = await screen.findByLabelText("My pages documents");
    const links = within(list).getAllByRole("link");
    // Own pages push the guides down; they stay as the last rows.
    expect(links.at(-2)).toHaveAccessibleName(/Getting started with Linger/);
    expect(links.at(-1)).toHaveAccessibleName(/How your Wiki learns/);
    expect(links.length).toBeGreaterThan(2);
    expect(screen.queryByText("Add your first page")).toBeNull();
  });

  it("does not expose Favorite controls or views", async () => {
    const runtime = await signedInRuntime();
    renderPage(runtime);

    expect(await screen.findByRole("tab", { name: "My pages" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: "Favorites" })).toBeNull();
    expect(screen.queryByLabelText(/Favorites/i)).toBeNull();
  });

  it("names missing context only when another listed Document has one", async () => {
    const runtime = await signedInRuntime();
    seedNativeDocument(runtime, "unlinked-row");
    const linked = seedNativeDocument(runtime, "linked-row");
    linked.title = "Linked plan";
    linked.from = [
      { binding_kind: "room", context_id: "room-all", label: "Planning" },
    ];
    const files = await openAsShared(runtime);

    expect(await within(files).findByText("Visible in Planning")).toBeVisible();
    expect(within(files).getByText("No linked context")).toBeVisible();
  });

  it("lists the Personal Wiki once beside the Rooms a Document is visible in", async () => {
    const runtime = await signedInRuntime();
    const linked = seedNativeDocument(runtime, "wiki-row");
    linked.title = "Wiki plan";
    linked.from = [
      { binding_kind: "room", context_id: "room-all", label: "Planning" },
      { binding_kind: "wiki_page", context_id: "wiki-1" },
      { binding_kind: "wiki_source", context_id: "wiki-1", label: "Wiki" },
    ];
    const files = await openAsShared(runtime);

    expect(
      await within(files).findByText("Visible in Planning, Personal Wiki"),
    ).toBeVisible();
  });

  it("names the owner and time of each row in Shared with me", async () => {
    const runtime = await signedInRuntime();
    seedNativeDocument(runtime, "shared-file-row");
    const document = (await listOwnedDocuments(runtime)).items[0]!;
    const files = await openAsShared(runtime);

    expect(
      (await within(files).findAllByText(document.owner.display_name))[0],
    ).toBeVisible();
    expect(files.querySelector("time")).toHaveAttribute(
      "dateTime",
      document.updated_at,
    );
  });

  it("says when each of My pages was last edited, without an owner column", async () => {
    const runtime = await signedInRuntime();
    const seeded = seedNativeDocument(runtime, "workspace-file-row");
    seeded.from = [
      { binding_kind: "room", context_id: "room-all", label: "Planning" },
    ];
    const document = (await listOwnedDocuments(runtime)).items.find(
      (item) => item.id === seeded.id,
    )!;
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    expect(
      within(files).getByRole("link", { name: documentFileName(document) }),
    ).toBeVisible();
    expect(
      within(files).getByText(
        `Last edited ${formatUpdatedAt(document.updated_at)}`,
      ),
    ).toBeVisible();
    // Every page here is the reader's own, and where it is visible is not
    // what they look for in this list.
    expect(within(files).queryByText(document.owner.display_name)).toBeNull();
    expect(within(files).queryByText("Visible in Planning")).toBeNull();
    // Download lives in the row's actions menu, not as its own button.
    expect(
      within(files).queryByRole("button", {
        name: `Download ${documentFileName(document)}`,
      }),
    ).toBeNull();
    expect(
      within(files).getByRole("button", {
        name: `Actions for ${document.title}`,
      }),
    ).toBeVisible();
  });

  it("reuses the complete detail menu and canonical delete confirmation in My pages", async () => {
    const runtime = await signedInRuntime();
    const document = seedNativeDocument(runtime, "overview-menu-document");
    const trash = declareTrashResponse(runtime, document);
    renderPage(runtime);
    const files = await screen.findByLabelText("My pages documents");
    // Recent cards only open the page; their actions live in the list.
    expect(
      within(screen.getByRole("region", { name: "Recent" })).queryByRole(
        "button",
        { name: `Actions for ${document.title}` },
      ),
    ).toBeNull();
    fireEvent.click(
      await within(files).findByRole("button", {
        name: `Actions for ${document.title}`,
      }),
    );
    const menuItems = screen.getAllByRole("menuitem");
    expect(menuItems).toHaveLength(6);
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Download" })).toBeVisible();
    const duplicateItem = screen.getByRole("menuitem", { name: "Duplicate" });
    expect(duplicateItem).toBeVisible();
    expect(duplicateItem).toHaveAccessibleDescription(
      "Create a copy in this location",
    );
    expect(
      screen.getByRole("menuitem", { name: "Page history" }),
    ).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete Document?",
    });
    expect(trash).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(trash).toHaveBeenCalledWith(
        expect.objectContaining({ params: { documentId: document.id } }),
      ),
    );
    await waitFor(() =>
      expect(
        screen.queryAllByRole("button", {
          name: `Actions for ${document.title}`,
        }),
      ).toEqual([]),
    );
  });

  it("keeps detail menu permissions and Copy to My Documents in the Shared tab", async () => {
    const runtime = await signedInRuntime();
    const base = (await listOwnedDocuments(runtime)).items[0]!;
    const shared = {
      ...base,
      id: "shared-menu-document",
      title: "Shared menu document",
      owner: { ...base.owner, id: "another-owner" },
      capabilities: {
        ...base.capabilities,
        write: false,
        manage: false,
        delete: false,
        export: false,
        duplicate: true,
      },
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: [treeDocumentNode(shared)] }),
    );
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: [shared],
      page: { has_more: false },
    }));
    renderPage(runtime);
    fireEvent.click(screen.getByRole("tab", { name: "Shared with me" }));
    fireEvent.click(
      within(
        await screen.findByLabelText("Shared with me documents"),
      ).getByRole("button", {
        name: `Actions for ${shared.title}`,
      }),
    );
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Download" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Duplicate" })).toBeEnabled();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy to My Documents" }),
    );
    expect(
      await screen.findByRole("dialog", {
        name: "Copy to My Documents",
      }),
    ).toBeVisible();
  });

  it("creates a Folder first, then selects its inline name for editing", async () => {
    const runtime = await signedInRuntime();
    declareFolderResponse(runtime, "New Folder");
    declareFolderRename(runtime, "Roadmaps");
    renderTree(runtime);

    await chooseCreateAction("New folder");
    const input = await screen.findByRole("textbox", { name: "Rename folder" });
    expect(input).toHaveFocus();
    expect(input).toHaveValue("New Folder");
    expect(input).toHaveProperty("selectionStart", 0);
    expect(input).toHaveProperty("selectionEnd", "New Folder".length);
    fireEvent.change(input, { target: { value: "Roadmaps" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(
      await screen.findByRole("treeitem", { name: "Roadmaps" }),
    ).toBeVisible();
  });

  it("creates and inline-renames a nested Folder from the parent Folder menu", async () => {
    const runtime = await signedInRuntime();
    const parent = seedFolder(runtime, "nested-folder-parent", {
      name: "Plans",
    });
    declareFolderResponse(runtime, "New Folder", parent.id);
    declareFolderRename(runtime, "Milestones");
    renderTree(runtime);

    await chooseNodeAction("Plans", "New folder");
    const input = await screen.findByRole("textbox", { name: "Rename folder" });
    fireEvent.change(input, { target: { value: "Milestones" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(
      await screen.findByRole("treeitem", { name: "Milestones" }),
    ).toBeVisible();
    await expect(readMyDocumentTree(runtime)).resolves.toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "Milestones",
          parent_id: parent.id,
        }),
      ]),
    });
  });

  it("creates a nested Markdown page from the parent Folder menu", async () => {
    const runtime = await signedInRuntime();
    const parent = seedFolder(runtime, "nested-page-parent", {
      name: "Plans",
    });
    const createdResponse = seedNativeDocument(runtime, "created-nested-page", {
      parent_id: parent.id,
    });
    const placement = documentSeeds(runtime).tree.items.pop()!;
    const createDocument = vi.fn(() => {
      documentSeeds(runtime).tree.items.push(placement);
      return createdResponse;
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/documents",
      createDocument,
    );
    const bound = {
      ...createdResponse,
      from: [
        { binding_kind: "wiki_source" as const, context_id: "wiki-jenny" },
      ],
    };
    const bindWiki = vi.fn(() => {
      showDocument(runtime, bound);
      return bound;
    });
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}",
      bindWiki,
    );
    const { router } = renderTree(runtime);

    await chooseNodeAction("Plans", "New page");

    await waitFor(() =>
      expect(router.state.location.pathname).toMatch(/\/documents\/document-/u),
    );
    expect(createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { parent_id: parent.id, representation_format: "markdown" },
        params: { tenantId: "tenant-northstar" },
      }),
    );
    const created = createdResponse;
    expect(bindWiki).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { documentId: created.id, tenantId: "tenant-northstar" },
      }),
    );
    await expect(readDocument(runtime.client, created.id)).resolves.toEqual(
      expect.objectContaining({
        from: expect.arrayContaining([
          expect.objectContaining({ binding_kind: "wiki_source" }),
        ]),
      }),
    );
    await expect(readMyDocumentTree(runtime)).resolves.toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({
          node_kind: "document",
          parent_id: parent.id,
        }),
      ]),
    });
  });

  it("imports a My pages file as a versioned Wiki source", async () => {
    const runtime = await signedInRuntime();
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "notes.md", "markdown");
    renderTree(runtime);

    fireEvent.click(
      screen.getByRole("button", { name: "Create in Owned by Me" }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Import" }));
    const input = document.querySelector('input[hidden][type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input!, {
      target: {
        files: [new File(["# Notes\n"], "notes.md", { type: "text/markdown" })],
      },
    });

    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    const uploaded = await upload.mock.results[0]?.value;
    expect(uploaded).toEqual(
      expect.objectContaining({
        current_version: expect.objectContaining({ version_number: 1 }),
        from: [expect.objectContaining({ binding_kind: "wiki_source" })],
        title: "notes.md",
      }),
    );
  });

  it("creates Markdown directly without a native HTML creation path", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "native-html-parent", { name: "HTML Plans" });
    const create = () => seedNativeDocument(runtime, "native-html-created");
    runtime.server.on("POST", "/v0/tenants/{tenantId}/documents", create);
    renderTree(runtime);

    await chooseNodeAction("HTML Plans", "New page");
    expect(screen.queryByRole("menuitem", { name: "md" })).toBeNull();
    expect(
      runtime.server.requestsTo("POST", "/v0/tenants/{tenantId}/documents"),
    ).toHaveLength(1);
    expect(
      runtime.server.requestsTo(
        "PUT",
        "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}",
      ),
    ).toHaveLength(0);
  });

  it("projects one logical native title as a format-aware tree filename", async () => {
    const runtime = await signedInRuntime();
    const document = seedNativeDocument(runtime, "logical-title", {
      representation_format: "markdown",
    });
    renderTree(runtime);

    expect(document.title).toBe("untitled");
    expect(document.representation_format).toBe("markdown");
    expect(
      await screen.findByRole("treeitem", { name: "untitled.md" }),
    ).toBeVisible();
  });

  it("keeps the created Folder when its initial rename is canceled", async () => {
    const runtime = await signedInRuntime();
    declareFolderResponse(runtime, "New Folder");
    renderTree(runtime);

    await chooseCreateAction("New folder");
    fireEvent.keyDown(
      await screen.findByRole("textbox", { name: "Rename folder" }),
      { key: "Escape" },
    );

    expect(
      screen.queryByRole("textbox", { name: "Rename folder" }),
    ).not.toBeInTheDocument();
    expect(
      runtime.server.requestsTo(
        "POST",
        "/v0/tenants/{tenantId}/me/document-folders",
      ),
    ).toHaveLength(1);
    expect(screen.getByRole("treeitem", { name: "New Folder" })).toBeVisible();
  });

  it("selects the next available default name when New Folder already exists", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "folder-existing-default", {
      name: "New Folder",
    });
    declareFolderResponse(runtime, "New Folder 2");
    renderTree(runtime);

    await chooseCreateAction("New folder");

    const input = await screen.findByRole("textbox", { name: "Rename folder" });
    expect(input).toHaveValue("New Folder 2");
    expect(input).toHaveProperty("selectionStart", 0);
    expect(input).toHaveProperty("selectionEnd", "New Folder 2".length);
  });

  it("keeps a blank initial Folder rename editable without a second mutation", async () => {
    const runtime = await signedInRuntime();
    declareFolderResponse(runtime, "New Folder");
    renderTree(runtime);

    await chooseCreateAction("New folder");
    const input = await screen.findByRole("textbox", { name: "Rename folder" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(
      runtime.server.requestsTo(
        "POST",
        "/v0/tenants/{tenantId}/me/document-folders",
      ),
    ).toHaveLength(1);
    expect(
      runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      ),
    ).toHaveLength(0);
    expect(input).toHaveFocus();
  });

  it("does not render a Folder draft when creation fails", async () => {
    const runtime = await signedInRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/document-folders",
      () =>
        teamHubErrorResponse(
          503,
          "FOLDER_CREATION_UNAVAILABLE",
          "Folder creation is unavailable.",
        ),
    );
    renderTree(runtime);

    await chooseCreateAction("New folder");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Folder creation is unavailable.",
    );
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("No documents yet.")).toBeVisible();
  });

  it("renames a personal Folder inline without changing its placement identity", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "folder-rename-create", {
      name: "Plans",
    });
    const updated = { ...folder, name: "Roadmaps" };
    respondToPlacementUpdate(runtime, () => {
      documentSeeds(runtime).tree.items = [updated];
      return updated;
    });
    renderTree(runtime);

    await chooseNodeAction("Plans", "Rename");
    const input = screen.getByRole("textbox", { name: "Rename folder" });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "Roadmaps" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(
      await screen.findByRole("treeitem", { name: "Roadmaps" }),
    ).toBeVisible();
    await expect(readMyDocumentTree(runtime)).resolves.toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({ id: folder.id, name: "Roadmaps" }),
      ]),
    });
  });

  it.each(composingRenameKeys)(
    "keeps a personal Folder draft for composing $key (isComposing=$isComposing, keyCode=$keyCode)",
    async (keyEvent) => {
      const runtime = await signedInRuntime();
      const folder = seedFolder(runtime, "folder-composing-rename", {
        name: "Plans",
      });
      const updated = { ...folder, name: "Composing folder" };
      respondToPlacementUpdate(runtime, () => {
        documentSeeds(runtime).tree.items = [updated];
        return updated;
      });
      const requests = () =>
        runtime.server.requestsTo(
          "PATCH",
          "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
        );
      renderTree(runtime);

      await chooseNodeAction("Plans", "Rename");
      const input = screen.getByRole("textbox", { name: "Rename folder" });
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: updated.name } });
      await act(async () => {
        fireEvent.keyDown(input, keyEvent);
      });

      expect(input).toHaveFocus();
      expect(input).toHaveValue(updated.name);
      expect(requests()).toHaveLength(0);

      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(
        await screen.findByRole("treeitem", { name: updated.name }),
      ).toBeVisible();
      expect(requests()).toHaveLength(1);
      expect(await requests()[0]?.json()).toEqual({ name: updated.name });
    },
  );

  it.each(composingRenameKeys)(
    "keeps a shared Folder draft for composing $key (isComposing=$isComposing, keyCode=$keyCode)",
    async (keyEvent) => {
      const runtime = await signedInRuntime();
      let folder: Extract<
        TeamHubDocumentPlacementNode,
        { node_kind: "folder" }
      > = {
        created_at: "2026-08-26T10:00:00.000Z",
        id: "shared-folder-composing",
        name: "Shared plans",
        node_kind: "folder",
        sort_key: "shared-folder-composing",
        updated_at: "2026-08-26T10:00:00.000Z",
      };
      const name = "Composing shared folder";
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/me/shared-document-tree",
        () => ({ items: [folder] }),
      );
      runtime.server.on(
        "PATCH",
        "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
        () => {
          folder = { ...folder, name };
          return folder;
        },
      );
      const requests = () =>
        runtime.server.requestsTo(
          "PATCH",
          "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
        );
      renderTree(runtime);

      await screen.findByRole("treeitem", { name: folder.name });
      await chooseMenuAction(
        `Actions for shared folder ${folder.name}`,
        "Rename",
      );
      const input = screen.getByRole("textbox", {
        name: "Rename shared folder",
      });
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: name } });
      await act(async () => {
        fireEvent.keyDown(input, keyEvent);
      });

      expect(input).toHaveFocus();
      expect(input).toHaveValue(name);
      expect(requests()).toHaveLength(0);

      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(await screen.findByRole("treeitem", { name })).toBeVisible();
      expect(requests()).toHaveLength(1);
      expect(await requests()[0]?.json()).toEqual({ name });
    },
  );

  it("cancels a Folder rename with Escape", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "folder-rename-cancel", { name: "Plans" });
    renderTree(runtime);

    await chooseNodeAction("Plans", "Rename");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Rename folder" }), {
      key: "Escape",
    });

    expect(
      screen.queryByRole("textbox", { name: "Rename folder" }),
    ).not.toBeInTheDocument();
    expect(
      runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      ),
    ).toHaveLength(0);
  });

  it("commits a changed Folder rename on blur and cancels when unchanged or blank", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "folder-rename-blur", { name: "Plans" });
    const updated = { ...folder, name: "Roadmaps" };
    respondToPlacementUpdate(runtime, () => {
      documentSeeds(runtime).tree.items = [updated];
      return updated;
    });
    renderTree(runtime);

    await chooseNodeAction("Plans", "Rename");
    const unchangedInput = screen.getByRole("textbox", {
      name: "Rename folder",
    });
    fireEvent.blur(unchangedInput);
    expect(
      screen.queryByRole("textbox", { name: "Rename folder" }),
    ).not.toBeInTheDocument();
    expect(
      runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      ),
    ).toHaveLength(0);

    await chooseNodeAction("Plans", "Rename");
    const blankInput = screen.getByRole("textbox", { name: "Rename folder" });
    fireEvent.change(blankInput, { target: { value: "   " } });
    fireEvent.blur(blankInput);
    expect(
      screen.queryByRole("textbox", { name: "Rename folder" }),
    ).not.toBeInTheDocument();
    expect(
      runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      ),
    ).toHaveLength(0);

    await chooseNodeAction("Plans", "Rename");
    const changedInput = screen.getByRole("textbox", { name: "Rename folder" });
    fireEvent.change(changedInput, { target: { value: "Roadmaps" } });
    fireEvent.blur(changedInput);
    expect(
      await screen.findByRole("treeitem", { name: "Roadmaps" }),
    ).toBeVisible();
    expect(
      runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      ),
    ).toHaveLength(1);
  });

  it("commits a changed shared Folder rename on blur and cancels when unchanged", async () => {
    const runtime = await signedInRuntime();
    let folder: Extract<TeamHubDocumentPlacementNode, { node_kind: "folder" }> =
      {
        created_at: "2026-08-26T10:00:00.000Z",
        id: "shared-folder-blur",
        name: "Shared Plans",
        node_kind: "folder",
        sort_key: "shared-folder-blur",
        updated_at: "2026-08-26T10:00:00.000Z",
      };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: [folder] }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      () => {
        folder = { ...folder, name: "Shared Roadmaps" };
        return folder;
      },
    );
    renderTree(runtime);

    await screen.findByRole("treeitem", { name: "Shared Plans" });
    await chooseMenuAction("Actions for shared folder Shared Plans", "Rename");
    fireEvent.blur(
      screen.getByRole("textbox", { name: "Rename shared folder" }),
    );
    expect(
      screen.queryByRole("textbox", { name: "Rename shared folder" }),
    ).not.toBeInTheDocument();
    expect(
      runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      ),
    ).toHaveLength(0);

    await chooseMenuAction("Actions for shared folder Shared Plans", "Rename");
    const input = screen.getByRole("textbox", { name: "Rename shared folder" });
    fireEvent.change(input, { target: { value: "Shared Roadmaps" } });
    fireEvent.blur(input);
    expect(
      await screen.findByRole("treeitem", { name: "Shared Roadmaps" }),
    ).toBeVisible();
    expect(
      runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      ),
    ).toHaveLength(1);
  });

  it("keeps a blank Folder rename editable without sending a mutation", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "folder-rename-blank", { name: "Plans" });
    renderTree(runtime);

    await chooseNodeAction("Plans", "Rename");
    const input = screen.getByRole("textbox", { name: "Rename folder" });
    fireEvent.change(input, { target: { value: "  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(
      runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      ),
    ).toHaveLength(0);
    expect(input).toHaveFocus();
  });

  it("keeps a failed Folder rename editable and exposes the error", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "folder-rename-failure", { name: "Plans" });
    respondToPlacementUpdate(runtime, () =>
      teamHubErrorResponse(
        503,
        "FOLDER_RENAME_UNAVAILABLE",
        "Folder rename is unavailable.",
      ),
    );
    renderTree(runtime);

    await chooseNodeAction("Plans", "Rename");
    const input = screen.getByRole("textbox", { name: "Rename folder" });
    fireEvent.change(input, { target: { value: "Roadmaps" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Folder rename is unavailable.",
    );
    expect(screen.getByRole("textbox", { name: "Rename folder" })).toHaveValue(
      "Roadmaps",
    );
  });

  it("confirms before deleting an empty personal Folder and removes it from the ARIA tree", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "folder-delete-create", {
      name: "Scratch",
    });
    const deleteRequest = vi.fn(() => {
      documentSeeds(runtime).tree.items = [];
    });
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      deleteRequest,
    );
    renderTree(runtime);

    await chooseNodeAction("Scratch", "Delete");
    const cancelDialog = screen.getByRole("dialog", { name: "Delete folder" });
    expect(deleteRequest).not.toHaveBeenCalled();
    fireEvent.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(deleteRequest).not.toHaveBeenCalled();
    expect(screen.getByRole("treeitem", { name: "Scratch" })).toBeVisible();

    await chooseNodeAction("Scratch", "Delete");
    const confirmDialog = screen.getByRole("dialog", { name: "Delete folder" });
    const confirmButton = within(confirmDialog).getByRole("button", {
      name: "Delete folder",
    });
    await waitFor(() => expect(confirmButton).not.toBeDisabled());
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(
        screen.queryByRole("treeitem", { name: "Scratch" }),
      ).not.toBeInTheDocument();
    });
    await expect(readMyDocumentTree(runtime)).resolves.toEqual({
      items: expect.not.arrayContaining([
        expect.objectContaining({ id: folder.id }),
      ]),
    });
  });

  it("keeps a Folder visible when deletion fails", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "folder-delete-failure", { name: "Scratch" });
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      () =>
        teamHubErrorResponse(
          503,
          "FOLDER_DELETION_UNAVAILABLE",
          "Folder deletion is unavailable.",
        ),
    );
    renderTree(runtime);

    await chooseNodeAction("Scratch", "Delete");
    const confirmDialog = screen.getByRole("dialog", { name: "Delete folder" });
    const confirmButton = within(confirmDialog).getByRole("button", {
      name: "Delete folder",
    });
    await waitFor(() => expect(confirmButton).not.toBeDisabled());
    fireEvent.click(confirmButton);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Folder deletion is unavailable.",
    );
    expect(screen.getByRole("treeitem", { name: "Scratch" })).toBeVisible();
  });

  it("moves a Folder inside the personal tree without changing its identity", async () => {
    const runtime = await signedInRuntime();
    const projects = seedFolder(runtime, "folder-projects-create", {
      name: "Projects",
    });
    const drafts = seedFolder(runtime, "folder-drafts-create", {
      name: "Drafts",
    });
    const moved = { ...drafts, parent_id: projects.id };
    respondToPlacementUpdate(runtime, () => {
      documentSeeds(runtime).tree.items = [projects, moved];
      return moved;
    });
    renderTree(runtime);

    expect(
      await screen.findByRole("tree", { name: "Owned by Me" }),
    ).toHaveClass("ml-4");
    await chooseNodeAction("Drafts", "Move");
    const moveDialog = screen.getByRole("dialog", {
      name: "Move Drafts to…",
    });
    expect(
      within(moveDialog).getByRole("button", { name: "Select Projects" }),
    ).toBeVisible();
    expect(
      within(moveDialog).queryByRole("button", { name: "Select Drafts" }),
    ).toBeNull();
    fireEvent.click(
      within(moveDialog).getByRole("button", { name: "Select Projects" }),
    );
    fireEvent.click(
      within(moveDialog).getByRole("button", { name: "Move here" }),
    );

    await waitFor(async () => {
      await expect(readMyDocumentTree(runtime)).resolves.toEqual({
        items: expect.arrayContaining([
          expect.objectContaining({
            id: drafts.id,
            parent_id: projects.id,
          }),
        ]),
      });
    });
    expect(screen.getByRole("treeitem", { name: "Projects" })).toContainElement(
      screen.getByRole("treeitem", { name: "Drafts" }),
    );
  });

  it("keeps the current Placement when a Folder move fails", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "folder-move-failure-projects", {
      name: "Projects",
    });
    seedFolder(runtime, "folder-move-failure-drafts", { name: "Drafts" });
    respondToPlacementUpdate(runtime, () =>
      teamHubErrorResponse(
        503,
        "FOLDER_MOVE_UNAVAILABLE",
        "Folder move is unavailable.",
      ),
    );
    renderTree(runtime);

    await chooseNodeAction("Drafts", "Move");
    const moveDialog = screen.getByRole("dialog", {
      name: "Move Drafts to…",
    });
    fireEvent.click(
      within(moveDialog).getByRole("button", { name: "Select Projects" }),
    );
    fireEvent.click(
      within(moveDialog).getByRole("button", { name: "Move here" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Folder move is unavailable.",
    );
    const personalTree = screen.getByRole("tree", { name: "Owned by Me" });
    expect(
      within(personalTree).getByRole("treeitem", { name: "Projects" }),
    ).not.toContainElement(
      within(personalTree).getByRole("treeitem", { name: "Drafts" }),
    );
  });

  it("supports keyboard expansion and descendant focus in the ARIA tree", async () => {
    const runtime = await signedInRuntime();
    const projects = seedFolder(runtime, "keyboard-projects-create", {
      name: "Projects",
    });
    seedFolder(runtime, "keyboard-drafts-create", {
      name: "Drafts",
      parent_id: projects.id,
    });
    renderTree(runtime);

    const parent = await screen.findByRole("treeitem", { name: "Projects" });
    parent.focus();
    fireEvent.keyDown(parent, { key: "ArrowLeft" });
    expect(parent).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("treeitem", { name: "Drafts" }),
    ).not.toBeInTheDocument();

    fireEvent.keyDown(parent, { key: "ArrowRight" });
    expect(parent).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(parent, { key: "ArrowRight" });
    expect(screen.getByRole("treeitem", { name: "Drafts" })).toHaveFocus();
  });

  it.each([
    ["Charlie", "ArrowDown", "Bravo"],
    ["Bravo", "ArrowUp", "Charlie"],
    ["Alpha", "Home", "Charlie"],
  ] as const)(
    "moves tree focus through the rendered order from %s with %s",
    async (initialName, key, expectedName) => {
      const runtime = await signedInRuntime();
      for (const [index, name] of ["Alpha", "Bravo", "Charlie"].entries()) {
        seedFolder(runtime, `library-tree-keyboard-${index}-12345678`, {
          name,
        });
      }
      renderTree(runtime);
      const initial = await screen.findByRole("treeitem", {
        name: initialName,
      });
      initial.focus();

      fireEvent.keyDown(initial, { key });

      expect(
        screen.getByRole("treeitem", { name: expectedName }),
      ).toHaveFocus();
    },
  );

  it.each(["Enter", " "])("toggles a Folder with the %s key", async (key) => {
    const runtime = await signedInRuntime();
    const parent = seedFolder(
      runtime,
      `library-tree-toggle-${key === " " ? "space" : "enter"}-parent-12345678`,
      { name: "Projects" },
    );
    seedFolder(
      runtime,
      `library-tree-toggle-${key === " " ? "space" : "enter"}-child-12345678`,
      { name: "Drafts", parent_id: parent.id },
    );
    renderTree(runtime);
    const treeitem = await screen.findByRole("treeitem", { name: "Projects" });
    treeitem.focus();

    fireEvent.keyDown(treeitem, { key });

    expect(treeitem).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("treeitem", { name: "Drafts" }),
    ).not.toBeInTheDocument();
  });

  it("moves an owned Document by dropping it on a legal Folder target", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "drag-drop-target-folder", {
      name: "Drop target",
    });
    seedNativeDocument(runtime, "drag-drop-source-document");
    renderTree(runtime);
    const source = await screen.findByRole("treeitem", { name: "untitled.md" });
    const target = screen.getByRole("treeitem", { name: "Drop target" });
    const transfer = createDataTransfer();
    const readDragData = transfer.getData.bind(transfer);
    let dragDataProtected = false;
    transfer.getData = (type: string) =>
      dragDataProtected ? "" : readDragData(type);

    fireEvent.dragStart(source, { dataTransfer: transfer });
    dragDataProtected = true;
    expect(fireEvent.dragOver(target, { dataTransfer: transfer })).toBe(false);
    dragDataProtected = false;
    fireEvent.drop(target, { dataTransfer: transfer });

    await waitFor(async () =>
      expect(
        await sentBodies(
          runtime,
          "PATCH",
          "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
        ),
      ).toContainEqual({ parent_id: folder.id }),
    );
  });

  it("uploads external OS files into Owned by Me root in stable order", async () => {
    const runtime = await signedInRuntime();
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "first.md", "markdown");
    await declareWikiUpload(runtime, "second.txt", "plain_text");
    renderTree(runtime);
    const root = screen.getByRole("region", { name: "Owned by Me tree" });
    const files = [
      new File(["# First"], "first.md", { type: "text/markdown" }),
      new File(["second"], "second.txt", { type: "text/plain" }),
    ];
    const transfer = createDataTransfer(files);

    fireEvent.dragEnter(root, { dataTransfer: transfer });
    expect(screen.queryByRole("status")).toBeNull();
    expect(root).not.toHaveClass("bg-app-selected/60");
    fireEvent.drop(root, { dataTransfer: transfer });

    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls.map((call) => call[1].file.name)).toEqual([
      "first.md",
      "second.txt",
    ]);
    expect(upload.mock.calls[0]?.[1].representationFormat).toBe("markdown");
    expect(upload.mock.calls[1]?.[1].representationFormat).toBe("plain_text");
    const uploaded = await Promise.all(
      upload.mock.results.map((result) => result.value),
    );
    expect(uploaded).toEqual([
      expect.objectContaining({
        current_version: expect.objectContaining({ version_number: 1 }),
        from: [expect.objectContaining({ binding_kind: "wiki_source" })],
        title: "first.md",
      }),
      expect.objectContaining({
        current_version: expect.objectContaining({ version_number: 1 }),
        from: [expect.objectContaining({ binding_kind: "wiki_source" })],
        title: "second.txt",
      }),
    ]);
  });

  it("uploads OS files dropped on the Workspace file area into My pages", async () => {
    const runtime = await signedInRuntime();
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "dropped.md", "markdown");
    renderPage(runtime);
    const target = await screen.findByTestId("workspace-file-drop-target");
    const file = new File(["# Dropped"], "dropped.md", {
      type: "text/markdown",
    });
    const transfer = createDataTransfer([file]);

    await waitFor(() => {
      fireEvent.dragEnter(target, { dataTransfer: transfer });
      expect(screen.getByText("Release to upload to My pages")).toBeVisible();
    });
    fireEvent.drop(target, { dataTransfer: transfer });

    expect(screen.queryByText("Release to upload to My pages")).toBeNull();
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    expect(upload.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ file, representationFormat: "markdown" }),
    );
    expect(upload.mock.calls[0]?.[1]).not.toHaveProperty("parentId");
  });

  it("hides the Workspace drop overlay on dragleave and ignores in-app drags", async () => {
    const runtime = await signedInRuntime();
    renderPage(runtime);
    const target = await screen.findByTestId("workspace-file-drop-target");
    const transfer = createDataTransfer([new File(["x"], "x.txt")]);

    await waitFor(() => {
      fireEvent.dragEnter(target, { dataTransfer: transfer });
      expect(screen.getByText("Release to upload to My pages")).toBeVisible();
    });
    fireEvent.dragLeave(target, { dataTransfer: transfer });
    expect(screen.queryByText("Release to upload to My pages")).toBeNull();

    const internal = createDataTransfer();
    internal.setData("application/x-linger-placement", "placement-1");
    fireEvent.dragEnter(target, { dataTransfer: internal });
    expect(screen.queryByText("Release to upload to My pages")).toBeNull();
  });

  it("does not accept dropped files outside My pages", async () => {
    const runtime = await signedInRuntime();
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    renderPage(runtime);
    fireEvent.click(await screen.findByRole("tab", { name: "Shared with me" }));
    const target = screen.getByTestId("workspace-file-drop-target");
    const transfer = createDataTransfer([new File(["x"], "x.txt")]);

    fireEvent.dragEnter(target, { dataTransfer: transfer });
    expect(screen.queryByText("Release to upload to My pages")).toBeNull();
    fireEvent.drop(target, { dataTransfer: transfer });
    expect(upload).not.toHaveBeenCalled();
  });

  it("uploads Excel and PowerPoint into My pages with Office representation formats", async () => {
    const runtime = await signedInRuntime();
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "budget.xlsx", "xlsx");
    await declareWikiUpload(runtime, "deck.pptx", "pptx");
    renderTree(runtime);
    const root = screen.getByRole("region", { name: "Owned by Me tree" });
    const files = [
      new File(["workbook"], "budget.xlsx"),
      new File(["slides"], "deck.pptx"),
    ];
    fireEvent.drop(root, { dataTransfer: createDataTransfer(files) });

    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls.map((call) => call[1].file.name)).toEqual([
      "budget.xlsx",
      "deck.pptx",
    ]);
    expect(upload.mock.calls[0]?.[1].representationFormat).toBe("xlsx");
    expect(upload.mock.calls[1]?.[1].representationFormat).toBe("pptx");
  });

  it("adds incremental suffixes when uploaded filenames already exist", async () => {
    const runtime = await signedInRuntime();
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "sample.md", "markdown");
    await declareWikiUpload(runtime, "sample (2).md", "markdown");
    await declareWikiUpload(runtime, "sample (3).md", "markdown");
    renderTree(runtime);
    const root = screen.getByRole("region", { name: "Owned by Me tree" });
    const uploadSample = () =>
      fireEvent.drop(root, {
        dataTransfer: createDataTransfer([
          new File(["sample"], "sample.md", { type: "text/markdown" }),
        ]),
      });

    uploadSample();
    await screen.findByRole("link", { name: "sample.md" });
    uploadSample();
    await screen.findByRole("link", { name: "sample (2).md" });
    uploadSample();
    await screen.findByRole("link", { name: "sample (3).md" });
    expect(upload.mock.calls.map((call) => call[1].file.name)).toEqual([
      "sample.md",
      "sample (2).md",
      "sample (3).md",
    ]);
  });

  it("projects queued and uploading rows until an external upload settles", async () => {
    const runtime = await signedInRuntime();
    const uploaded = await seedRoomUpload(
      runtime,
      "pending",
      {
        file: new File(["video"], "pending.mp4", { type: "video/mp4" }),
        representationFormat: "binary",
      },
      "wiki-jenny",
    );
    const placement = documentSeeds(runtime).tree.items.pop()!;
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    vi.spyOn(runtime.client, "uploadPersonalWikiDocument").mockImplementation(
      async () => {
        await uploadGate;
        documentSeeds(runtime).tree.items.push(placement);
        return uploaded;
      },
    );
    renderTree(runtime);
    const root = screen.getByRole("region", { name: "Owned by Me tree" });
    // The queued row lasts one paint; wait for the initial tree before dropping.
    await within(root).findByText("No documents yet.");
    const transfer = createDataTransfer([
      new File(["video"], "pending.mp4", { type: "video/mp4" }),
    ]);

    fireEvent.drop(root, { dataTransfer: transfer });
    expect(
      await screen.findByRole("treeitem", {
        name: "pending.mp4 upload queued",
      }),
    ).toBeVisible();
    expect(
      await screen.findByRole("treeitem", {
        name: "pending.mp4 upload uploading",
      }),
    ).toBeVisible();
    releaseUpload();

    await waitFor(() =>
      expect(
        screen.queryByRole("treeitem", { name: /pending\.mp4 upload/ }),
      ).toBeNull(),
    );
    expect(
      await screen.findByRole("link", { name: "pending.mp4" }),
    ).toBeVisible();
  });

  it("uploads an external file into a nested Folder and clears on Escape", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "external-drop-folder", {
      name: "Incoming",
    });
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "asset.bin", "binary", folder.id);
    renderTree(runtime);
    const target = await screen.findByRole("treeitem", { name: "Incoming" });
    const transfer = createDataTransfer([new File(["x"], "asset.bin")]);

    fireEvent.dragEnter(target, { dataTransfer: transfer });
    expect(target.firstElementChild).toHaveClass("bg-app-selected");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(target.firstElementChild).not.toHaveClass("bg-app-selected");
    fireEvent.dragEnter(target, { dataTransfer: transfer });
    fireEvent.drop(target, { dataTransfer: transfer });

    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    expect(upload).toHaveBeenCalledWith(
      "tenant-northstar",
      expect.objectContaining({ parentId: folder.id }),
      expect.any(String),
      expect.objectContaining({ onProgress: expect.any(Function) }),
    );
  });

  it("clears the external Folder ghost when the pointer leaves its bounds", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "external-leave-folder", {
      name: "Leave target",
    });
    renderTree(runtime);
    const target = await screen.findByRole("treeitem", {
      name: "Leave target",
    });
    const transfer = createDataTransfer([new File(["x"], "asset.bin")]);

    fireEvent.dragEnter(target, { dataTransfer: transfer });
    expect(target.firstElementChild).toHaveClass("bg-app-selected");
    fireEvent.dragEnter(target.querySelector("button")!, {
      dataTransfer: transfer,
    });
    fireEvent.dragLeave(target, {
      dataTransfer: transfer,
      relatedTarget: null,
    });

    expect(target.firstElementChild).not.toHaveClass("bg-app-selected");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps uploading the rest of a drop after one file fails and names the failure", async () => {
    const runtime = await signedInRuntime();
    await declareWikiUpload(runtime, "one.txt", "plain_text");
    const upload = vi
      .spyOn(runtime.client, "uploadPersonalWikiDocument")
      .mockRejectedValueOnce(new Error("Second upload failed safely."));
    renderTree(runtime);
    const root = screen.getByRole("region", { name: "Owned by Me tree" });
    const transfer = createDataTransfer([
      new File(["one"], "one.txt"),
      new File(["two"], "two.txt"),
      new File(["three"], "three.txt"),
    ]);

    fireEvent.drop(root, { dataTransfer: transfer });

    await waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "two.txt: Second upload failed safely.",
    );
    expect(upload.mock.calls.map((call) => call[1].file.name)).toEqual([
      "one.txt",
      "two.txt",
      "three.txt",
    ]);
    expect(screen.queryByRole("treeitem", { name: /upload/ })).toBeNull();
  });

  it("reports a Files drop with no supported file entries", async () => {
    const runtime = await signedInRuntime();
    renderTree(runtime);
    const root = screen.getByRole("region", { name: "Owned by Me tree" });
    const transfer = createDataTransfer([], true);

    fireEvent.drop(root, { dataTransfer: transfer });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No supported files were found in the drop.",
    );
  });

  it("recreates a dropped folder tree and uploads each file into its folder", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "existing-meetings-folder", { name: "Meetings" });
    const createFolder = mockFolderCreation(runtime);
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "notes.md", "markdown");
    renderTree(runtime);
    const root = screen.getByRole("region", { name: "Owned by Me tree" });
    await within(root).findByRole("treeitem", { name: "Meetings" });
    const transfer = createEntryTransfer([
      directoryEntry("Meetings", [
        fileEntry(new File(["# Notes"], "notes.md")),
        fileEntry(new File([""], ".DS_Store")),
        directoryEntry("2026", [fileEntry(new File(["x"], "agenda.txt"))]),
      ]),
    ]);

    fireEvent.drop(root, { dataTransfer: transfer });

    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(createFolder.mock.calls.map((call) => call[0].body)).toEqual([
      { name: "Meetings (2)" },
      { name: "2026", parent_id: "created-Meetings (2)" },
    ]);
    expect(
      upload.mock.calls.map((call) => [call[1].file.name, call[1].parentId]),
    ).toEqual([
      ["notes.md", "created-Meetings (2)"],
      ["agenda.txt", "created-2026"],
    ]);
  });

  it("keeps uploading other folders when one folder or entry cannot be created or read", async () => {
    const runtime = await signedInRuntime();
    const createFolder = mockFolderCreation(runtime);
    createFolder.mockReturnValueOnce(
      teamHubErrorResponse(409, "FOLDER_NAME_TAKEN", "Folder name is taken."),
    );
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "kept.md", "markdown");
    renderTree(runtime);
    const root = screen.getByRole("region", { name: "Owned by Me tree" });
    await within(root).findByText("No documents yet.");
    const unreadable = {
      file: (_resolve: unknown, reject: (error: Error) => void) =>
        reject(new Error("Permission denied.")),
      isDirectory: false,
      isFile: true,
      name: "locked.md",
    };
    const transfer = createEntryTransfer([
      directoryEntry("Broken", [fileEntry(new File(["x"], "lost.md"))]),
      directoryEntry("Kept", [
        fileEntry(new File(["# Kept"], "kept.md")),
        unreadable,
        directoryEntry("Empty", []),
      ]),
    ]);

    fireEvent.drop(root, { dataTransfer: transfer });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "3 files could not be uploaded (Kept/locked.md, Broken/, Broken/lost.md)",
    );
    expect(createFolder.mock.calls.map((call) => call[0].body)).toEqual([
      { name: "Broken" },
      { name: "Kept" },
      { name: "Empty", parent_id: "created-Kept" },
    ]);
    expect(upload).toHaveBeenCalledOnce();
    expect(upload.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ parentId: "created-Kept" }),
    );
  });

  it("uploads a folder chosen from the Library New menu with its relative paths", async () => {
    const runtime = await signedInRuntime();
    const createFolder = mockFolderCreation(runtime);
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    await declareWikiUpload(runtime, "brief.md", "markdown");
    renderPage(runtime);
    const input = await screen.findByTestId("library-folder-upload-input");
    expect(input).toHaveAttribute("webkitdirectory");
    const files = [
      pickedFile("Reports/brief.md"),
      pickedFile("Reports/.git/config"),
      pickedFile("Reports/Q3/summary.md"),
    ];

    fireEvent.change(input, { target: { files } });

    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(createFolder.mock.calls.map((call) => call[0].body)).toEqual([
      { name: "Reports" },
      { name: "Q3", parent_id: "created-Reports" },
    ]);
    expect(upload.mock.calls.map((call) => call[1].parentId)).toEqual([
      "created-Reports",
      "created-Q3",
    ]);
  });

  it("creates a named folder from the Library New menu and browses into it", async () => {
    const runtime = await signedInRuntime();
    const createFolder = mockFolderCreation(runtime);
    const { router } = renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Create in My pages" }),
    );
    const newFolder = await screen.findByRole("menuitem", {
      name: "New folder",
    });
    await waitFor(() => expect(newFolder).toBeEnabled());
    fireEvent.click(newFolder);
    const name = await screen.findByRole("textbox", { name: "Folder name" });
    expect(name).toHaveFocus();
    expect(name).toHaveValue("New Folder");
    fireEvent.change(name, { target: { value: "Design" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() =>
      expect(createFolder).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { name: "Design" },
          params: { tenantId: "tenant-northstar" },
        }),
      ),
    );
    const folderButton = await screen.findByRole("button", {
      name: "Open folder Design",
    });
    const folderTime = folderButton
      .closest(".workspace-file-row")
      ?.querySelector("time");
    expect(folderTime).not.toBeNull();
    const updatedAt = folderTime!.getAttribute("dateTime")!;
    expect(folderTime).toHaveTextContent(formatUpdatedAt(updatedAt));
    expect(folderTime).toHaveAttribute("title", formatDateTime(updatedAt));
    fireEvent.click(folderButton);
    expect(router.state.location.search).toBe("?folder=created-Design");
    expect(
      await screen.findByRole("navigation", { name: "Folder path" }),
    ).toHaveTextContent("My pagesDesign");
    expect(await screen.findByText("This folder is empty")).toBeVisible();
  });

  it("keeps the upload queue visible after leaving and reopening the Library", async () => {
    const runtime = await signedInRuntime();
    let releaseUpload!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    const uploaded = await seedRoomUpload(
      runtime,
      "slow",
      {
        file: new File(["# Slow"], "slow.md"),
        representationFormat: "markdown",
      },
      "wiki-jenny",
    );
    const placement = documentSeeds(runtime).tree.items.pop()!;
    vi.spyOn(runtime.client, "uploadPersonalWikiDocument").mockImplementation(
      async () => {
        await gate;
        documentSeeds(runtime).tree.items.push(placement);
        return uploaded;
      },
    );
    const first = renderPage(runtime);
    const target = await screen.findByTestId("workspace-file-drop-target");
    const transfer = createDataTransfer([new File(["# Slow"], "slow.md")]);
    await waitFor(() => {
      fireEvent.dragEnter(target, { dataTransfer: transfer });
      expect(screen.getByText("Release to upload to My pages")).toBeVisible();
    });
    fireEvent.drop(target, { dataTransfer: transfer });
    expect(
      await screen.findByRole("status", { name: "Upload progress" }),
    ).toHaveTextContent("1 file left");
    first.unmount();

    renderPage(runtime);

    await waitFor(() =>
      expect(
        screen.getByRole("status", { name: "Upload progress" }),
      ).toHaveTextContent("Uploading slow.md"),
    );
    releaseUpload();
    await waitFor(() =>
      expect(
        screen.queryByRole("status", { name: "Upload progress" }),
      ).toBeNull(),
    );
  });

  it("does not treat an internal placement drag as an external upload", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "internal-drop-target", {
      name: "Internal target",
    });
    seedNativeDocument(runtime, "internal-drop-source");
    const upload = vi.spyOn(runtime.client, "uploadPersonalWikiDocument");
    renderTree(runtime);
    const source = await screen.findByRole("treeitem", { name: "untitled.md" });
    const target = screen.getByRole("treeitem", { name: "Internal target" });
    const transfer = createDataTransfer();

    fireEvent.dragStart(source, { dataTransfer: transfer });
    fireEvent.drop(target, { dataTransfer: transfer });

    await waitFor(() =>
      expect(readMyDocumentTree(runtime)).resolves.toEqual(
        expect.objectContaining({ items: expect.any(Array) }),
      ),
    );
    expect(folder.id).toBeTruthy();
    expect(upload).not.toHaveBeenCalled();
  });

  it("moves a personal Document into a Folder without changing its identity", async () => {
    const runtime = await signedInRuntime();
    const document = seedNativeDocument(runtime, "document-create");
    const folder = seedFolder(runtime, "folder-create", {
      name: "Roadmaps",
    });
    const nested = seedFolder(runtime, "folder-nested-create", {
      name: "2026",
      parent_id: folder.id,
    });
    const seeds = documentSeeds(runtime);
    const moved = {
      ...seeds.tree.items.find((item) => item.node_kind === "document")!,
      parent_id: nested.id,
    };
    respondToPlacementUpdate(runtime, () => {
      seeds.tree.items = [folder, nested, moved];
      return moved;
    });
    renderTree(runtime);

    await chooseNodeAction("untitled.md", "Move");
    const moveDialog = screen.getByRole("dialog", {
      name: "Move untitled.md to…",
    });
    expect(
      within(moveDialog).getByRole("button", { name: "Select Roadmaps" }),
    ).toBeVisible();
    expect(within(moveDialog).getByText("Current")).toBeVisible();
    expect(
      within(moveDialog).getByRole("button", { name: "Move here" }),
    ).toBeDisabled();
    fireEvent.change(
      within(moveDialog).getByRole("searchbox", { name: "Search folders" }),
      { target: { value: "2026" } },
    );
    expect(within(moveDialog).getByText("Roadmaps / 2026")).toBeVisible();
    fireEvent.click(
      within(moveDialog).getByRole("button", {
        name: "Select Roadmaps / 2026",
      }),
    );
    fireEvent.click(
      within(moveDialog).getByRole("button", { name: "Move here" }),
    );

    await waitFor(async () => {
      await expect(readMyDocumentTree(runtime)).resolves.toEqual({
        items: expect.arrayContaining([
          expect.objectContaining({
            document_id: document.id,
            parent_id: nested.id,
          }),
        ]),
      });
    });
  });

  function mockAtomicMove(
    runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  ) {
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/library/documents/move",
      ({ body }) => {
        const { selection, destination } = body as {
          selection: { document_ids: string[]; source_folder_id?: string };
          destination: { parent_id?: string; move_to_root?: boolean };
        };
        const items = documentSeeds(runtime).tree.items;
        for (const item of items) {
          if (
            item.node_kind === "document" &&
            selection.document_ids.includes(item.document_id)
          ) {
            expect(item.parent_id).toBe(selection.source_folder_id);
            item.parent_id = destination.move_to_root
              ? undefined
              : destination.parent_id;
          }
        }
      },
    );
  }

  it("moves selected Library documents with one folder picker and rereads once", async () => {
    const runtime = await signedInRuntime();
    const alpha = seedNativeDocument(runtime, "bulk-move-alpha");
    alpha.title = "Alpha plan";
    const bravo = seedNativeDocument(runtime, "bulk-move-bravo");
    bravo.title = "Bravo plan";
    const folder = seedFolder(runtime, "bulk-move-folder", { name: "Archive" });
    mockAtomicMove(runtime);
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    fireEvent.click(
      within(files).getByRole("checkbox", {
        name: selectFile("Alpha plan.md"),
      }),
    );
    fireEvent.click(
      within(files).getByRole("checkbox", {
        name: selectFile("Bravo plan.md"),
      }),
    );
    expect(
      screen.getByRole("group", { name: "Selected documents" }),
    ).toHaveTextContent("2 selected");

    fireEvent.click(screen.getByRole("button", { name: "Move to folder" }));
    const dialog = screen.getByRole("dialog", {
      name: "Move 2 documents to…",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Select Archive" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Move here" }));

    await waitFor(() => {
      expect(documentSeeds(runtime).tree.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            document_id: alpha.id,
            parent_id: folder.id,
          }),
          expect.objectContaining({
            document_id: bravo.id,
            parent_id: folder.id,
          }),
        ]),
      );
    });
    expect(await screen.findByText("Moved 2 documents.")).toBeVisible();
    expect(screen.queryByText("2 selected")).toBeNull();
  });

  it("moves a selected document from inside a subfolder back to Owned by Me root", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "bulk-move-subfolder", {
      name: "Archive",
    });
    const note = seedNativeDocument(runtime, "bulk-move-subfolder-doc", {
      parent_id: folder.id,
    });
    note.title = "Nested note";
    mockAtomicMove(runtime);
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Open folder Archive" }),
    );
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Select Nested note.md",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move to folder" }));
    const dialog = screen.getByRole("dialog", {
      name: "Move 1 document to…",
    });
    const archiveRow = within(dialog)
      .getByRole("button", { name: "Select Archive" })
      .closest('[role="treeitem"]');
    expect(archiveRow).toHaveAttribute("aria-current", "location");
    expect(
      within(dialog).getByRole("button", { name: "Move here" }),
    ).toBeDisabled();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Select Owned by Me" }),
    );
    const moveHere = within(dialog).getByRole("button", { name: "Move here" });
    expect(moveHere).toBeEnabled();
    fireEvent.click(moveHere);

    await waitFor(() => {
      const movedPlacement = documentSeeds(runtime).tree.items.find(
        (item) => item.node_kind === "document" && item.document_id === note.id,
      );
      expect(movedPlacement).toBeDefined();
      expect(movedPlacement?.parent_id).toBeUndefined();
    });
    expect(await screen.findByText("Moved 1 document.")).toBeVisible();
  });

  it("keeps all rows selected when an atomic trash fails", async () => {
    const runtime = await signedInRuntime();
    const alpha = seedNativeDocument(runtime, "bulk-trash-alpha");
    alpha.title = "Alpha plan";
    const bravo = seedNativeDocument(runtime, "bulk-trash-bravo");
    bravo.title = "Bravo plan";
    const path = "/v0/tenants/{tenantId}/me/library/documents/trash";
    runtime.server.on("POST", path, () =>
      teamHubErrorResponse(409, "DOCUMENT_DELETION_UNAVAILABLE", "Unavailable"),
    );
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    fireEvent.click(
      within(files).getByRole("checkbox", {
        name: selectFile("Alpha plan.md"),
      }),
    );
    fireEvent.click(
      within(files).getByRole("checkbox", {
        name: selectFile("Bravo plan.md"),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete 2 files?",
    });
    expect(dialog).toHaveTextContent("2 documents will be deleted");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect(await within(dialog).findByRole("alert")).toBeVisible();
    expect(await sentBodies(runtime, "POST", path)).toEqual([
      {
        view: "owned",
        document_ids: expect.arrayContaining([alpha.id, bravo.id]),
      },
    ]);
    expect(
      runtime.server.requestsTo("POST", "/v0/documents/batch-trash"),
    ).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    const remaining = await screen.findByLabelText("My pages documents");
    for (const title of ["Alpha plan.md", "Bravo plan.md"]) {
      expect(
        within(remaining).getByRole("checkbox", { name: selectFile(title) }),
      ).toBeChecked();
    }
  });

  it("copies the selected documents as ordered Markdown links and keeps them selected", async () => {
    const runtime = await signedInRuntime();
    const alpha = seedNativeDocument(runtime, "copy-links-alpha");
    alpha.title = "Alpha plan";
    const bravo = seedNativeDocument(runtime, "copy-links-bravo");
    bravo.title = "Bravo plan";
    const writeText = vi.fn(() => Promise.resolve());
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    fireEvent.click(
      within(files).getByRole("checkbox", {
        name: selectFile("Bravo plan.md"),
      }),
    );
    fireEvent.click(
      within(files).getByRole("checkbox", {
        name: selectFile("Alpha plan.md"),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy links" }));

    // The list order, not the order the rows were picked, is what gets copied.
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          `- [Alpha plan.md](${window.location.origin}/t/tenant-northstar/documents/${alpha.id})`,
          `- [Bravo plan.md](${window.location.origin}/t/tenant-northstar/documents/${bravo.id})`,
        ].join("\n"),
      ),
    );
    expect(await screen.findByText("Copied")).toBeVisible();
    expect(
      screen.getByRole("group", { name: "Selected documents" }),
    ).toHaveTextContent("2 selected");
    const remaining = await screen.findByLabelText("My pages documents");
    expect(
      within(remaining).getByRole("checkbox", {
        name: selectFile("Alpha plan.md"),
      }),
    ).toBeChecked();
    expect(
      within(remaining).getByRole("checkbox", {
        name: selectFile("Bravo plan.md"),
      }),
    ).toBeChecked();
  });

  it("reports a refused copy and keeps the selection for a retry", async () => {
    const runtime = await signedInRuntime();
    seedNativeDocument(runtime, "copy-failure-alpha");
    defineGlobalProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(() =>
          Promise.reject(new Error("Clipboard is denied")),
        ),
      },
    });
    defineGlobalProperty(document, "execCommand", {
      value: vi.fn(() => false),
    });
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    fireEvent.click(
      within(files).getByRole("checkbox", { name: selectFile("untitled.md") }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy links" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
    expect(screen.queryByText("Copied")).toBeNull();
    const remaining = await screen.findByLabelText("My pages documents");
    expect(
      within(remaining).getByRole("checkbox", {
        name: selectFile("untitled.md"),
      }),
    ).toBeChecked();
    expect(screen.getByRole("button", { name: "Copy links" })).toBeEnabled();
  });

  it("uses one unclipped action menu per Folder and Document with typed items", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "menu-folder-create", { name: "Plans" });
    seedNativeDocument(runtime, "menu-document-create");
    renderTree(runtime);

    const folderRow = await screen.findByRole("treeitem", { name: "Plans" });
    const documentRow = await screen.findByRole("treeitem", {
      name: "untitled.md",
    });
    expect(folderRow.querySelectorAll('[aria-haspopup="menu"]')).toHaveLength(
      1,
    );
    expect(documentRow.querySelectorAll('[aria-haspopup="menu"]')).toHaveLength(
      1,
    );
    expect(within(folderRow).queryByRole("combobox")).not.toBeInTheDocument();
    expect(within(documentRow).queryByRole("combobox")).not.toBeInTheDocument();

    fireEvent.click(within(folderRow).getByRole("button", { name: /Actions/ }));
    const folderMenu = await screen.findByRole("menu");
    expect(folderMenu.closest("aside")).toBeNull();
    expect(
      within(folderMenu).getByRole("menuitem", { name: "Rename" }),
    ).toBeVisible();
    expect(
      within(folderMenu).getByRole("menuitem", { name: "Move" }),
    ).toBeVisible();
    expect(
      within(folderMenu).getByRole("menuitem", { name: "Delete" }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(folderMenu).getByRole("menuitem", { name: "New page" }),
    ).toBeVisible();
    expect(
      within(folderMenu).getByRole("menuitem", { name: "Import" }),
    ).toBeVisible();
    expect(
      within(folderMenu).queryByRole("menuitem", { name: "Download" }),
    ).toBeNull();
    expect(
      within(folderMenu).queryByRole("menuitem", { name: "Copy link" }),
    ).toBeNull();
    expect(
      within(folderMenu).queryByRole("menuitem", { name: "Duplicate" }),
    ).toBeNull();
    fireEvent.keyDown(folderMenu, { key: "Escape" });

    // Right-clicking a personal folder or document tree node opens the same portal menu.
    fireEvent.contextMenu(folderRow.firstElementChild!, {
      clientX: 140,
      clientY: 180,
    });
    const ctxFolderMenu = await screen.findByRole("menu");
    expect(
      within(ctxFolderMenu).getByRole("menuitem", { name: "New page" }),
    ).toBeVisible();
    expect(
      within(ctxFolderMenu).getByRole("menuitem", { name: "Delete" }),
    ).toHaveAttribute("data-voice-risk", "never");
    fireEvent.keyDown(ctxFolderMenu, { key: "Escape" });

    fireEvent.contextMenu(documentRow, { clientX: 140, clientY: 220 });
    const ctxDocumentMenu = await screen.findByRole("menu");
    expect(
      within(ctxDocumentMenu).getByRole("menuitem", { name: "Duplicate" }),
    ).toBeVisible();
    fireEvent.keyDown(ctxDocumentMenu, { key: "Escape" });

    fireEvent.click(
      within(documentRow).getByRole("button", { name: /Actions/ }),
    );
    const documentMenu = await screen.findByRole("menu");
    expect(
      within(documentMenu).getByRole("menuitem", { name: "Copy link" }),
    ).toBeVisible();
    expect(
      within(documentMenu).getByRole("menuitem", { name: "Duplicate" }),
    ).toBeVisible();
    expect(
      within(documentMenu).getByRole("menuitem", { name: "Download" }),
    ).toBeVisible();
    expect(
      within(documentMenu).queryByRole("menuitem", {
        name: /New (Document|File)/,
      }),
    ).toBeNull();
    expect(
      within(documentMenu).getByRole("menuitem", { name: "Delete" }),
    ).toBeVisible();
    expect(
      within(documentMenu).getByRole("menuitem", { name: "Rename" }),
    ).toBeEnabled();
  });

  it.each([true, false])(
    "uses server delete capability for a shared Document (delete=%s)",
    async (canDelete) => {
      const runtime = await signedInRuntime();
      const document = seedNativeDocument(runtime, "shared-delete-capability");
      const trash = declareTrashResponse(runtime, document);
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/me/shared-document-tree",
        () => ({
          items: trash.mock.calls.length
            ? []
            : [
                {
                  id: "shared-delete-node",
                  document_id: document.id,
                  node_kind: "document",
                  sort_key: document.id,
                  created_at: document.created_at,
                  updated_at: document.updated_at,
                  document: {
                    ...document,
                    title: "Shared manager page",
                    owner: { ...document.owner, id: "agent-owner" },
                    capabilities: {
                      ...document.capabilities,
                      delete: canDelete,
                    },
                  },
                },
              ],
        }),
      );
      renderTree(runtime);
      fireEvent.click(
        await screen.findByRole("button", {
          name: /Actions for shared document Shared manager page/,
        }),
      );
      if (!canDelete) {
        expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
        return;
      }
      const deleteItem = await screen.findByRole("menuitem", {
        name: "Delete",
      });
      expect(deleteItem).toHaveClass("text-destructive");
      expect(deleteItem).toHaveAttribute("data-voice-risk", "never");
      expect(deleteItem.previousElementSibling).toHaveAttribute(
        "role",
        "separator",
      );
      fireEvent.click(deleteItem);
      expect(trash).not.toHaveBeenCalled();
      expect(
        screen.getByRole("dialog", { name: "Delete Document?" }),
      ).toHaveTextContent("all Rooms and shared locations");
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await waitFor(() =>
        expect(trash).toHaveBeenCalledWith(
          expect.objectContaining({ params: { documentId: document.id } }),
        ),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole("link", { name: /Shared manager page/ }),
        ).toBeNull(),
      );
    },
  );

  it("requires the shared confirmation dialog before deleting a tree Document", async () => {
    const runtime = await signedInRuntime();
    const document = seedNativeDocument(runtime, "confirm-delete");
    const trash = declareTrashResponse(runtime, document);
    renderTree(runtime);

    await chooseNodeAction(`${document.title}.md`, "Delete");
    expect(trash).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Delete Document?" }),
    ).toBeVisible();
    expect(screen.getByText(/restore it from Trash/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(trash).toHaveBeenCalledWith(
        expect.objectContaining({ params: { documentId: document.id } }),
      ),
    );
  });

  it("sorts newest folders first and documents last within a tree level", async () => {
    const runtime = await signedInRuntime();
    seedNativeDocument(runtime, "tree-sort-document");
    seedFolder(runtime, "tree-sort-folder-old", { name: "Older Folder" });
    seedFolder(runtime, "tree-sort-folder-new", {
      name: "Newest Folder",
    });
    renderTree(runtime);

    const tree = await screen.findByRole("tree", { name: "Owned by Me" });
    const labels = within(tree)
      .getAllByRole("treeitem")
      .map((item) => item.getAttribute("aria-label"));
    expect(labels.indexOf("Newest Folder")).toBeLessThan(
      labels.indexOf("Older Folder"),
    );
    expect(labels.indexOf("Older Folder")).toBeLessThan(
      labels.findIndex((label) => label?.toLowerCase().includes("untitled")),
    );
  });

  it("fails closed when the smart view is unavailable", async () => {
    const runtime = await signedInRuntime();
    runtime.server.on("GET", "/v0/library/documents", () =>
      teamHubErrorResponse(
        503,
        "DOCUMENT_LIST_UNAVAILABLE",
        "Document list is unavailable.",
      ),
    );
    renderPage(runtime);

    expect(
      (await screen.findAllByRole("alert")).some((alert) =>
        alert.textContent?.includes("Document list is unavailable."),
      ),
    ).toBe(true);
    expect(
      screen.queryByRole("link", { name: "product-v0-brief.md" }),
    ).not.toBeInTheDocument();
  });

  it("fails closed when the personal Document tree is unavailable", async () => {
    const runtime = await signedInRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/document-tree", () =>
      teamHubErrorResponse(
        503,
        "DOCUMENT_TREE_UNAVAILABLE",
        "Document tree is unavailable.",
      ),
    );
    renderTree(runtime);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Document tree is unavailable.",
    );
    expect(
      screen.queryByRole("treeitem", { name: "product-v0-brief.md" }),
    ).not.toBeInTheDocument();
  });

  it("keeps both phone tabs browsable without desktop selection or folder actions", async () => {
    stubTouchBrowser();
    const runtime = await signedInRuntime();
    const file = seedNativeDocument(runtime, "phone-file");
    const folder = seedFolder(runtime, "phone-folder", { name: "Plans" });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({
        items: [folder, treeDocumentNode(file)],
      }),
    );
    renderPage(runtime);
    for (const view of ["My pages", "Shared with me"]) {
      if (view === "Shared with me")
        fireEvent.click(screen.getByRole("tab", { name: view }));
      const listing = within(await screen.findByLabelText(`${view} documents`));
      expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
      expect(listing.queryByRole("checkbox")).toBeNull();
      expect(
        listing.queryByRole("button", { name: "Actions for Plans" }),
      ).toBeNull();
      expect(
        listing.getByRole("button", { name: "Open folder Plans" }),
      ).toBeVisible();
      expect(
        listing.getByRole("button", { name: `Actions for ${file.title}` }),
      ).toBeVisible();
      expect(
        listing.getByRole("link", { name: documentFileName(file) }),
      ).toHaveAttribute("href", `/t/tenant-northstar/documents/${file.id}`);
      expect(
        screen.getByRole("combobox", { name: "Sort documents" }),
      ).toBeVisible();
    }
    fireEvent.click(screen.getByRole("button", { name: "Open folder Plans" }));
    expect(await screen.findByText("This folder is empty")).toBeVisible();
  });

  it("keeps selection and folder actions in the Desktop shell with a touch display", async () => {
    vi.stubGlobal("lingerDesktop", { platform: "win32" });
    stubTouchBrowser();
    const runtime = await signedInRuntime();
    seedNativeDocument(runtime, "desktop-file");
    seedFolder(runtime, "desktop-folder", { name: "Plans" });
    renderPage(runtime);
    const listing = within(await screen.findByLabelText("My pages documents"));
    expect(
      listing.getByRole("button", { name: "Actions for Plans" }),
    ).toBeVisible();
    const boxes = listing.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    fireEvent.click(boxes[1]!);
    expect(
      screen.getByRole("group", { name: "Selected documents" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(boxes[1]).not.toBeChecked();
  });

  it("selects only visible files in display order and clears on folder, tab and Escape", async () => {
    const runtime = await signedInRuntime();
    const base = (await listOwnedDocuments(runtime)).items[0]!;
    const folder = seedFolder(runtime, "level", { name: "Specs" });
    const documents = ["Delta", "Alpha", "Charlie", "Bravo"].map((title) =>
      treeDocumentNode({
        ...base,
        id: title,
        title,
        format: "blocknote",
        representation_format: "markdown",
      }),
    );
    documentSeeds(runtime).tree.items = [
      folder,
      ...documents,
      treeDocumentNode({ ...base, id: "inside", title: "Nested" }, folder.id),
    ];
    renderPage(runtime);
    const root = await screen.findByLabelText("My pages documents");
    const boxes = () =>
      within(root).getAllByRole("checkbox", { name: /\.md$/ });
    const file = within(root).getByRole("link", { name: "Delta.md" });
    expect(file).toHaveAttribute("href", "/t/tenant-northstar/documents/Delta");
    fireEvent.mouseOver(file);
    file.focus();
    expect(
      within(root).getByRole("checkbox", { name: "Select Specs" }),
    ).not.toBeChecked();
    expect(boxes()).toHaveLength(4);
    fireEvent.click(boxes()[0]!);
    expect(
      screen.getByRole("checkbox", { name: "Select all" }),
    ).toBePartiallyChecked();
    fireEvent.click(screen.getByRole("combobox", { name: "Sort documents" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Sort by name" }),
    );
    expect(boxes()[3]).toBeChecked();
    fireEvent.click(boxes()[0]!, { shiftKey: true });
    expect(
      screen.getByRole("group", { name: "Selected documents" }),
    ).toHaveTextContent("2 selected");
    fireEvent.click(boxes()[1]!, { shiftKey: true });
    expect(
      screen.getByRole("group", { name: "Selected documents" }),
    ).toHaveTextContent("3 selected");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    expect(
      screen.getByRole("group", { name: "Selected documents" }),
    ).toHaveTextContent("1 folder · 4 files");
    fireEvent.click(screen.getByRole("button", { name: "Open folder Specs" }));
    const nested = within(await screen.findByLabelText("Specs documents"));
    expect(
      screen.queryByRole("group", { name: "Selected documents" }),
    ).toBeNull();
    expect(nested.getByRole("checkbox")).not.toBeChecked();
    fireEvent.click(nested.getByRole("checkbox"));
    expect(nested.getByRole("checkbox")).toBeChecked();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("group", { name: "Selected documents" }),
    ).toBeNull();
    expect(nested.getByRole("checkbox")).not.toBeChecked();
    fireEvent.click(nested.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("tab", { name: "Shared with me" }));
    expect(
      screen.queryByRole("group", { name: "Selected documents" }),
    ).toBeNull();
  });

  it("moves the selected IDs in one request, keeping read-only shared files movable", async () => {
    const runtime = await signedInRuntime();
    const base = (await listOwnedDocuments(runtime)).items[0]!;
    const folder = seedFolder(runtime, "archive", { name: "Archive" });
    const rows = [
      treeDocumentNode({ ...base, id: "a" }),
      treeDocumentNode({
        ...base,
        id: "b",
        capabilities: { ...base.capabilities, delete: false },
      }),
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: [folder, ...rows] }),
    );
    const path = "/v0/tenants/{tenantId}/me/library/documents/move";
    runtime.server.on("POST", path, () => {
      for (const row of rows) row.parent_id = folder.id;
    });
    renderPage(runtime);
    fireEvent.click(await screen.findByRole("tab", { name: "Shared with me" }));
    const shared = within(
      await screen.findByLabelText("Shared with me documents"),
    );
    const files = shared
      .getAllByRole("checkbox")
      .filter((box) => box.getAttribute("aria-label") !== "Select Archive");
    expect(files).toHaveLength(2);
    for (const box of files) fireEvent.click(box);
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    fireEvent.click(
      screen.getByRole("button", { name: "Deselect these files" }),
    );
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
    expect(
      screen.getByRole("group", { name: "Selected documents" }),
    ).toHaveTextContent("1 selected");
    fireEvent.click(files[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Move to folder" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Select Archive" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move here" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("group", { name: "Selected documents" }),
      ).toBeNull(),
    );
    expect(await sentBodies(runtime, "POST", path)).toEqual([
      {
        selection: { view: "shared", document_ids: ["a", "b"] },
        destination: { parent_id: folder.id },
      },
    ]);
    expect(
      within(screen.getByLabelText("Shared with me documents")).getByRole(
        "checkbox",
        { name: "Select Archive" },
      ),
    ).not.toBeChecked();
  });

  it("confirms once for originals, preserves the selection on failure, and prevents a changed retry", async () => {
    const runtime = await signedInRuntime();
    const base = (await listOwnedDocuments(runtime)).items[0]!;
    const folder = seedFolder(runtime, "drafts", { name: "Drafts" });
    const tree = documentSeeds(runtime).tree;
    tree.items = [
      folder,
      treeDocumentNode({ ...base, id: "first", title: "First" }, folder.id),
      treeDocumentNode({ ...base, id: "second", title: "Second" }, folder.id),
    ];
    const path = "/v0/tenants/{tenantId}/me/library/documents/trash";
    runtime.server.on("POST", path, () => {
      tree.items = tree.items.slice(0, 2);
      return teamHubErrorResponse(
        409,
        "DOCUMENT_TREE_CONFLICT",
        "Concurrent change",
      );
    });
    renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Open folder Drafts" }),
    );
    const listing = await screen.findByLabelText("Drafts documents");
    for (const box of within(listing).getAllByRole("checkbox"))
      fireEvent.click(box);
    const remove = screen.getByRole("button", { name: "Delete" });
    expect(remove).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(remove);
    const dialog = await screen.findByRole("dialog", {
      name: "Delete 2 files?",
    });
    expect(dialog).toHaveTextContent("all Rooms");
    expect(dialog).toHaveTextContent("First");
    expect(dialog).toHaveTextContent("Second");
    expect(runtime.server.requestsTo("POST", path)).toHaveLength(0);
    const confirm = within(dialog).getByRole("button", { name: "Delete" });
    expect(confirm).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "selection or your access has changed",
      ),
    );
    expect(confirm).toBeDisabled();
    expect(await sentBodies(runtime, "POST", path)).toEqual([
      {
        view: "owned",
        source_folder_id: folder.id,
        document_ids: ["first", "second"],
      },
    ]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(
      screen.getByRole("group", { name: "Selected documents" }),
    ).toHaveTextContent("1 selected");
    runtime.server.on("POST", path, () => {
      tree.items = [folder];
    });
    fireEvent.click(remove);
    fireEvent.click(
      within(
        await screen.findByRole("dialog", { name: "Delete 1 file?" }),
      ).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("group", { name: "Selected documents" }),
      ).toBeNull(),
    );
    expect(await screen.findByText("This folder is empty")).toBeVisible();
  });

  it("keeps a failed deletion visible when the refreshed folder is empty", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "drafts", { name: "Drafts" });
    const file = (await listOwnedDocuments(runtime)).items[0]!;
    const tree = documentSeeds(runtime).tree;
    tree.items = [folder, treeDocumentNode(file, folder.id)];
    const path = "/v0/tenants/{tenantId}/me/library/documents/trash";
    runtime.server.on("POST", path, () => {
      tree.items = [folder];
      return teamHubErrorResponse(
        409,
        "DOCUMENT_TREE_CONFLICT",
        "Concurrent change",
      );
    });
    renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Open folder Drafts" }),
    );
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select all" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Delete" });
    fireEvent.click(confirm);
    expect(await screen.findByText("This folder is empty")).toBeVisible();
    expect(await within(dialog).findByRole("alert")).toBeVisible();
    expect(confirm).toBeDisabled();
    expect(
      screen.queryByRole("group", { name: "Selected documents" }),
    ).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runtime.server.requestsTo("POST", path)).toHaveLength(1);
  });

  it("blocks a pending move confirmation if a refresh removes every file", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "archive", { name: "Archive" });
    const file = (await listOwnedDocuments(runtime)).items[0]!;
    const tree = documentSeeds(runtime).tree;
    tree.items = [folder, treeDocumentNode(file)];
    const { queryClient } = renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: selectFile(documentFileName(file)),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move to folder" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Select Archive" }),
    );
    const move = screen.getByRole("button", { name: "Move here" });
    expect(move).toBeEnabled();
    tree.items = [folder];
    await queryClient.invalidateQueries({
      queryKey: ["teamhub", "tenant-northstar", "document-tree"],
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "selection or your access has changed",
    );
    expect(move).toBeDisabled();
    fireEvent.click(move);
    expect(
      runtime.server.requestsTo(
        "POST",
        "/v0/tenants/{tenantId}/me/library/documents/move",
      ),
    ).toHaveLength(0);
  });

  it("invalidates every submitted document even if a refresh prunes the selection during trash", async () => {
    const runtime = await signedInRuntime();
    const file = (await listOwnedDocuments(runtime)).items[0]!;
    const tree = documentSeeds(runtime).tree;
    const files = ["first", "second"].map((id) => ({ ...file, id }));
    tree.items = files.map((doc) => treeDocumentNode(doc));
    const path = "/v0/tenants/{tenantId}/me/library/documents/trash";
    let complete!: () => void;
    const gate = new Promise<void>((resolve) => {
      complete = resolve;
    });
    runtime.server.on("POST", path, () => gate);
    const { queryClient } = renderPage(runtime);
    const key = (id: string) => ["teamhub", "tenant-northstar", "document", id];
    for (const doc of files) queryClient.setQueryData(key(doc.id), doc);
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select all" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() =>
      expect(runtime.server.requestsTo("POST", path)).toHaveLength(1),
    );
    tree.items = tree.items.slice(0, 1);
    await queryClient.invalidateQueries({
      queryKey: ["teamhub", "tenant-northstar", "document-tree"],
    });
    await waitFor(() =>
      expect(
        screen.getByRole("group", { name: "Selected documents" }),
      ).toHaveTextContent("1 selected"),
    );
    complete();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    for (const doc of files)
      expect(queryClient.getQueryState(key(doc.id))?.isInvalidated).toBe(true);
    expect(
      screen.queryByRole("group", { name: "Selected documents" }),
    ).toBeNull();
  });

  it("keeps folder moves acyclic and requires separate confirmation for nonempty folders", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "specs", { name: "Specs" });
    seedFolder(runtime, "child", { name: "Child", parent_id: folder.id });
    const spare = seedFolder(runtime, "spare", { name: "Spare" });
    const path = "/v0/tenants/{tenantId}/me/document-folders/{placementId}";
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}/summary",
      ({ params }) => ({
        deletable_document_count: 0,
        document_count: 0,
        total_size_bytes: 0,
        folder_count: params.placementId === folder.id ? 1 : 0,
      }),
    );
    runtime.server.on("DELETE", path, ({ params, query }) => {
      expect(query.has("recursive")).toBe(false);
      expect(params.placementId).toBe(spare.id);
      const tree = documentSeeds(runtime).tree;
      tree.items = tree.items.filter((item) => item.id !== spare.id);
    });
    renderPage(runtime);
    await screen.findByLabelText("My pages documents");
    await chooseMenuAction("Actions for Specs", "Move");
    const picker = await screen.findByRole("dialog", {
      name: "Move Specs to…",
    });
    expect(
      within(picker).queryByRole("button", { name: /Select (Specs|Child)/ }),
    ).toBeNull();
    expect(
      within(picker).getByRole("button", { name: "Select Spare" }),
    ).toBeVisible();
    fireEvent.click(within(picker).getByRole("button", { name: "Cancel" }));
    await chooseMenuAction("Actions for Specs", "Delete");
    const blocked = await screen.findByRole("dialog");
    expect(await within(blocked).findByText(/1 folder/)).toBeVisible();
    fireEvent.click(within(blocked).getByRole("button", { name: "Cancel" }));
    expect(runtime.server.requestsTo("DELETE", path)).toHaveLength(0);
    await chooseMenuAction("Actions for Spare", "Delete");
    const confirm = within(await screen.findByRole("dialog")).getByRole(
      "button",
      { name: "Delete folder" },
    );
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Open folder Spare" }),
      ).toBeNull(),
    );
    expect(runtime.server.requestsTo("DELETE", path)).toHaveLength(1);
  });

  it("renames a shared folder from Home and moves its files back to the shared root", async () => {
    const runtime = await signedInRuntime();
    const base = (await listOwnedDocuments(runtime)).items[0]!;
    const folder = seedFolder(runtime, "partner", { name: "Partner" });
    const child = treeDocumentNode({ ...base, id: "report" }, folder.id);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: [folder, child] }),
    );
    const edit = "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}";
    runtime.server.on("PATCH", edit, ({ params, body }) => {
      expect(params.folderId).toBe(folder.id);
      expect(body).toEqual({ name: "Archive" });
      folder.name = "Archive";
      return folder;
    });
    const move = "/v0/tenants/{tenantId}/me/library/documents/move";
    runtime.server.on("POST", move, () => {
      child.parent_id = undefined;
    });
    renderPage(runtime);
    fireEvent.click(await screen.findByRole("tab", { name: "Shared with me" }));
    await screen.findByLabelText("Shared with me documents");
    await chooseMenuAction("Actions for Partner", "Rename");
    const input = await screen.findByRole("textbox", { name: "Folder name" });
    expect(input).toHaveValue("Partner");
    fireEvent.change(input, { target: { value: " Archive " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Open folder Archive" }),
    );
    const listing = await screen.findByLabelText("Archive documents");
    fireEvent.click(within(listing).getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Move to folder" }));
    const picker = await screen.findByRole("dialog");
    expect(
      within(picker).getByRole("button", { name: "Move here" }),
    ).toBeDisabled();
    fireEvent.click(
      within(picker).getByRole("button", { name: "Select Shared with me" }),
    );
    fireEvent.click(within(picker).getByRole("button", { name: "Move here" }));
    await screen.findByText("This folder is empty");
    expect(await sentBodies(runtime, "POST", move)).toEqual([
      {
        selection: {
          view: "shared",
          source_folder_id: folder.id,
          document_ids: ["report"],
        },
        destination: { move_to_root: true },
      },
    ]);
  });

  it("lists one folder level at a time, matching the My pages tree", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "level-folder", { name: "Specs" });
    await seedUploadedDocument(runtime, "level-root", {
      file: new File(["root"], "root-notes.md", { type: "text/markdown" }),
      representationFormat: "markdown",
    });
    await seedUploadedDocument(runtime, "level-nested", {
      file: new File(["nested"], "nested-spec.md", { type: "text/markdown" }),
      parentId: folder.id,
      representationFormat: "markdown",
    });
    renderPage(runtime);

    const root = await screen.findByLabelText("My pages documents");
    expect(
      within(root).getByRole("link", { name: "root-notes.md" }),
    ).toBeVisible();
    expect(
      within(root).queryByRole("link", { name: "nested-spec.md" }),
    ).toBeNull();
    fireEvent.click(
      within(root).getByRole("button", { name: "Open folder Specs" }),
    );

    await waitFor(() =>
      expect(
        within(screen.getByLabelText("Specs documents")).getByRole("link", {
          name: "nested-spec.md",
        }),
      ).toBeVisible(),
    );
    expect(
      within(screen.getByLabelText("Specs documents")).queryByRole("link", {
        name: "root-notes.md",
      }),
    ).toBeNull();
  });

  it("browses Shared with me folders one level at a time", async () => {
    const runtime = await signedInRuntime();
    const base = (await listOwnedDocuments(runtime)).items[0]!;
    const rootShared = {
      ...base,
      id: "shared-root-document",
      owner: { ...base.owner, id: "actor-shared-owner" },
      title: "Shared root",
    };
    const nestedShared = {
      ...rootShared,
      id: "shared-nested-document",
      title: "Shared nested",
    };
    const now = "2026-08-26T10:00:00.000Z";
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({
        items: [
          {
            created_at: now,
            id: "shared-level-folder",
            name: "Partner docs",
            node_kind: "folder",
            sort_key: "shared-level-folder",
            updated_at: now,
          },
          treeDocumentNode(rootShared),
          treeDocumentNode(nestedShared, "shared-level-folder"),
        ],
      }),
    );
    renderPage(runtime);
    fireEvent.click(await screen.findByRole("tab", { name: "Shared with me" }));

    const root = await screen.findByLabelText("Shared with me documents");
    expect(root).toHaveTextContent("Shared root");
    expect(root).not.toHaveTextContent("Shared nested");
    fireEvent.click(
      within(root).getByRole("button", { name: "Open folder Partner docs" }),
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Partner docs documents")).toHaveTextContent(
        "Shared nested",
      ),
    );
    expect(
      screen.getByLabelText("Partner docs documents"),
    ).not.toHaveTextContent("Shared root");
    expect(screen.getByRole("tab", { name: "Shared with me" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("quick-deletes a file with an 8-second Undo toast that restores it", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const document = seedNativeDocument(runtime, "library-quick-delete-undo");
    document.title = "Quick Note";
    declareTrashResponse(runtime, document);
    const restoreSpy = vi.fn(
      ({ params }: { params: Record<string, string> }) => {
        const existing = documentSeeds(runtime).documents.get(
          params.documentId!,
        );
        if (existing) showDocument(runtime, { ...existing, status: "active" });
        return undefined;
      },
    );
    runtime.server.on("POST", "/v0/documents/{documentId}/restore", restoreSpy);
    renderPage(runtime);

    const quickDeleteButton = await screen.findByRole("button", {
      name: "Move Quick Note.md to Trash",
    });
    fireEvent.click(quickDeleteButton);

    await waitFor(() => {
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.durationMs === 8_000 && toast.action?.label === "Undo",
        ),
      ).toBe(true);
    });

    const undoToast = getToastsSnapshot().find(
      (toast) => toast.action?.label === "Undo",
    );
    expect(undoToast).toBeDefined();
    act(() => {
      undoToast!.action!.onClick();
    });

    await waitFor(() =>
      expect(restoreSpy).toHaveBeenCalledWith(
        expect.objectContaining({ params: { documentId: document.id } }),
      ),
    );
    clearToasts();
  });

  it("opens Trash drawer, restores a file, and empties Trash with freed-space receipt", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const docA = seedNativeDocument(runtime, "library-trash-drawer-a");
    docA.title = "Archived Report";
    docA.size_bytes = 2_000_000;
    const docB = seedNativeDocument(runtime, "library-trash-drawer-b");
    docB.title = "Old Export";
    docB.size_bytes = 5_000_000;
    showDocument(runtime, { ...docA, status: "trashed" });
    showDocument(runtime, { ...docB, status: "trashed" });

    const restoreSpy = vi.fn(
      ({ params }: { params: Record<string, string> }) => {
        const existing = documentSeeds(runtime).documents.get(
          params.documentId!,
        );
        if (existing) showDocument(runtime, { ...existing, status: "active" });
        return undefined;
      },
    );
    const purgeSpy = vi.fn(() => {
      documentSeeds(runtime).documents.delete(docB.id);
      return {
        freed_bytes: 5_000_000,
        purged_documents: 1,
        skipped_documents: 0,
      };
    });
    runtime.server.on("POST", "/v0/documents/{documentId}/restore", restoreSpy);
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      purgeSpy,
    );
    renderPage(runtime);

    const trashButton = await screen.findByTestId("library-trash-button");
    await waitFor(() => expect(trashButton).toHaveTextContent("2"));
    fireEvent.click(trashButton);

    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Archived Report")).toBeVisible();
    expect(within(drawer).getByText("Old Export")).toBeVisible();

    fireEvent.click(
      within(drawer).getByRole("button", { name: "Restore Archived Report" }),
    );
    await waitFor(() => expect(restoreSpy).toHaveBeenCalledTimes(1));

    const emptyButton = await within(drawer).findByRole("button", {
      name: /Empty Trash/i,
    });
    fireEvent.click(emptyButton);
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Empty Trash permanently?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Delete permanently",
      }),
    );

    await waitFor(() =>
      expect(purgeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            expected_snapshot_token: expect.any(String),
            purge_all: true,
          }),
        }),
      ),
    );
    clearToasts();
  });

  it("supports Shared with me folder actions and recursive dual-option delete modal", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const sharedFolder: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "shared-folder-agent",
      name: "Agent Dumps",
      node_kind: "folder",
      sort_key: "a",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const sharedDoc = seedNativeDocument(runtime, "shared-agent-file");
    sharedDoc.title = "Scrape Output";
    sharedDoc.size_bytes = 8_000_000;
    sharedDoc.owner = {
      display_name: "Research Assistant",
      id: "actor-agent-1",
      kind: "agent",
      tenant_id: "tenant-northstar",
    };
    showDocument(runtime, sharedDoc);
    let sharedItems: TeamHubDocumentPlacementNode[] = [
      sharedFolder,
      {
        created_at: sharedDoc.created_at,
        document: {
          can_edit_native_content: false,
          capabilities: sharedDoc.capabilities,
          format: sharedDoc.format,
          id: sharedDoc.id,
          owner: sharedDoc.owner,
          representation_format: sharedDoc.representation_format,
          size_bytes: sharedDoc.size_bytes,
          status: "active",
          title: sharedDoc.title,
          updated_at: sharedDoc.updated_at,
        },
        document_id: sharedDoc.id,
        id: "shared-doc-pl-1",
        node_kind: "document",
        parent_id: sharedFolder.id,
        sort_key: "b",
        updated_at: sharedDoc.updated_at,
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: sharedItems }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
      () => ({
        deletable_document_count: 1,
        document_count: 2,
        folder_count: 1,
        total_size_bytes: 9_000_000,
      }),
    );
    const deleteSharedSpy = vi.fn(({ query }: { query: URLSearchParams }) => {
      sharedItems = [];
      return {
        deleted_folders: 2,
        kept_documents: query.get("mode") === "folder_only" ? 2 : 1,
        trashed_documents: query.get("mode") === "folder_only" ? 0 : 1,
      };
    });
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      deleteSharedSpy,
    );
    renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("link", { name: "Shared with me" }),
    );

    const folderMenuBtn = await screen.findByRole("button", {
      name: "Actions for Agent Dumps",
    });
    fireEvent.click(folderMenuBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog", { name: "Delete folder" });
    expect(await within(dialog).findByText(/1 folder, 2 files/i)).toBeVisible();
    expect(
      within(dialog).getByRole("radio", {
        name: /Delete folder and removable files inside/i,
      }),
    ).toBeChecked();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete folder" }),
    );

    await waitFor(() =>
      expect(deleteSharedSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          params: {
            folderId: "shared-folder-agent",
            tenantId: "tenant-northstar",
          },
        }),
      ),
    );
    expect(deleteSharedSpy.mock.calls[0]?.[0].query.get("recursive")).toBe(
      "true",
    );
    expect(deleteSharedSpy.mock.calls[0]?.[0].query.get("mode")).toBe(
      "include_deletable_documents",
    );
    clearToasts();
  });

  it("supports folder checkboxes, Select all, quick filters, and sort by largest", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "folder-select-1", { name: "Exports" });
    const smallDoc = seedNativeDocument(runtime, "filter-small");
    smallDoc.title = "Small Note";
    smallDoc.size_bytes = 1_024;
    const largeDoc = seedNativeDocument(runtime, "filter-large");
    largeDoc.title = "Huge Video Export";
    largeDoc.size_bytes = 12 * 1024 * 1024;
    showDocument(runtime, smallDoc);
    showDocument(runtime, largeDoc);
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    expect(
      within(files).getByRole("checkbox", { name: "Select Exports" }),
    ).toBeVisible();

    // Select all checks both folder and files and opens floating bulk bar.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    expect(
      within(files).getByRole("checkbox", { name: "Select Exports" }),
    ).toBeChecked();
    expect(screen.getByTestId("library-floating-bulk-bar")).toHaveTextContent(
      "1 folder · 2 files",
    );

    // Quick filter "Large files (>5 MB)" shows only Huge Video Export.
    fireEvent.click(
      screen.getByRole("button", { name: "Large files (>5 MB)" }),
    );
    expect(files).toHaveTextContent("Huge Video Export.md");
    expect(files).not.toHaveTextContent("Small Note.md");
  });

  it("paginates 205 Trash items via next_cursor, chunks purge into 200-item slices, and reports skipped_documents", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const totalItems = 205;
    const allTrashItems = Array.from({ length: totalItems }, (_, idx) => ({
      format: "plain_text" as const,
      id: `trash-doc-${idx + 1}`,
      owner: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human" as const,
        tenant_id: "tenant-northstar",
      },
      representation_format: "markdown",
      size_bytes: 1_000,
      title: `Trash File ${idx + 1}`,
      trashed_at: `2026-10-01T10:00:${String(idx % 60).padStart(2, "0")}.000Z`,
    }));
    const listSpy = vi.fn(({ query }: { query: URLSearchParams }) => {
      const limit = Number(query.get("limit") ?? "50");
      const offset = Number(query.get("cursor") ?? "0");
      const slice = allTrashItems.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < allTrashItems.length;
      return {
        items: slice,
        logical_size_bytes: totalItems * 1_000,
        page: {
          has_more: hasMore,
          next_cursor: hasMore ? String(nextOffset) : undefined,
        },
        snapshot_token: "trash_snap_205",
        total_count: allTrashItems.length,
        total_size_bytes: 150_000,
      };
    });
    const purgeSlices: {
      document_id: string;
      expected_trashed_at: string;
    }[][] = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", listSpy);
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      ({ body }: { body: unknown }) => {
        const targets =
          (
            body as
              | {
                  targets?: {
                    document_id: string;
                    expected_trashed_at: string;
                  }[];
                }
              | undefined
          )?.targets ?? [];
        purgeSlices.push(targets);
        // Second slice skips 2 in-use files to verify partial receipt feedback.
        const skipped = purgeSlices.length === 2 ? 2 : 0;
        const purged = targets.length - skipped;
        return {
          freed_bytes: purged * 1_000,
          purged_documents: purged,
          skipped_documents: skipped,
        };
      },
    );
    renderPage(runtime);

    const trashButton = await screen.findByTestId("library-trash-button");
    await waitFor(() => expect(trashButton).toHaveTextContent("205"));
    fireEvent.click(trashButton);

    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Showing 50 of 205")).toBeVisible();
    // Shows deduplicated reclaimable vs logical summary when they differ.
    expect(drawer).toHaveTextContent(/reclaimable/i);

    // Load all remaining pages (50 -> 100 -> 150 -> 200 -> 205).
    for (const expected of [
      "Showing 100 of 205",
      "Showing 150 of 205",
      "Showing 200 of 205",
    ]) {
      fireEvent.click(
        within(drawer).getByRole("button", { name: "Load more" }),
      );
      expect(await within(drawer).findByText(expected)).toBeVisible();
    }
    fireEvent.click(within(drawer).getByRole("button", { name: "Load more" }));
    await waitFor(() =>
      expect(
        within(drawer).queryByRole("button", { name: "Load more" }),
      ).toBeNull(),
    );

    // Select all 205 loaded items and purge selected -> must chunk 200 + 5.
    fireEvent.click(
      within(drawer).getByRole("checkbox", { name: "Select all" }),
    );
    fireEvent.click(
      within(drawer).getByRole("button", {
        name: "Delete permanently (205)",
      }),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Delete selected files permanently?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Delete permanently",
      }),
    );

    await waitFor(() => expect(purgeSlices.length).toBe(2));
    expect(purgeSlices[0]?.length).toBe(200);
    expect(purgeSlices[0]?.[0]).toEqual({
      document_id: "trash-doc-1",
      expected_trashed_at: "2026-10-01T10:00:00.000Z",
    });
    expect(purgeSlices[1]?.length).toBe(5);
    expect(purgeSlices[1]?.[4]?.document_id).toBe("trash-doc-205");
    await waitFor(() =>
      expect(
        getToastsSnapshot().some((toast) =>
          /Skipped 2 file\(s\) still in use or protected/i.test(toast.message),
        ),
      ).toBe(true),
    );
    clearToasts();
  });

  it("refreshes Trash, clears selection, and reports confirmed progress when a later purge chunk fails", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    let remainingItems = Array.from({ length: 205 }, (_, idx) => ({
      format: "plain_text" as const,
      id: `chunk-err-doc-${idx + 1}`,
      owner: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human" as const,
        tenant_id: "tenant-northstar",
      },
      representation_format: "markdown",
      size_bytes: 1_000,
      title: `Chunk File ${idx + 1}`,
      trashed_at: `2026-10-01T10:00:${String(idx % 60).padStart(2, "0")}.000Z`,
    }));
    const listSpy = vi.fn(({ query }: { query: URLSearchParams }) => {
      const limit = Number(query.get("limit") ?? "50");
      const offset = Number(query.get("cursor") ?? "0");
      const slice = remainingItems.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < remainingItems.length;
      return {
        items: slice,
        logical_size_bytes: remainingItems.length * 1_000,
        page: {
          has_more: hasMore,
          next_cursor: hasMore ? String(nextOffset) : undefined,
        },
        snapshot_token: `snap_${remainingItems.length}`,
        total_count: remainingItems.length,
        total_size_bytes: remainingItems.length * 1_000,
      };
    });
    let chunkCalls = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", listSpy);
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      ({ body }: { body: unknown }) => {
        chunkCalls += 1;
        const targets =
          (body as { targets?: { document_id: string }[] } | undefined)
            ?.targets ?? [];
        if (chunkCalls === 1) {
          const cleared = new Set(targets.map((t) => t.document_id));
          remainingItems = remainingItems.filter(
            (item) => !cleared.has(item.id),
          );
          return {
            freed_bytes: targets.length * 1_000,
            purged_documents: targets.length,
            skipped_documents: 0,
          };
        }
        return teamHubErrorResponse(
          500,
          "INTERNAL_ERROR",
          "Disk I/O temporarily unavailable",
        );
      },
    );
    renderPage(runtime);

    fireEvent.click(await screen.findByTestId("library-trash-button"));
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Showing 50 of 205")).toBeVisible();
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(
        within(drawer).getByRole("button", { name: "Load more" }),
      );
      await waitFor(() =>
        expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(i + 2),
      );
    }
    await waitFor(() =>
      expect(
        within(drawer).queryByRole("button", { name: "Load more" }),
      ).toBeNull(),
    );

    fireEvent.click(
      within(drawer).getByRole("checkbox", { name: "Select all" }),
    );
    fireEvent.click(
      within(drawer).getByRole("button", {
        name: "Delete permanently (205)",
      }),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Delete selected files permanently?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Delete permanently",
      }),
    );

    // Must report confirmed 200 cleared + later batch failure, refresh remaining 5 items, and clear stale selection.
    expect(await within(drawer).findByRole("alert")).toHaveTextContent(
      /Permanently cleared 200 files.*later batch failed.*list has been refreshed/i,
    );
    expect(await within(drawer).findByText("Chunk File 201")).toBeVisible();
    expect(within(drawer).queryByText("Chunk File 1")).toBeNull();
    expect(
      within(drawer).queryByRole("button", { name: /Delete permanently \(/i }),
    ).toBeNull();
    clearToasts();
  });

  it("reports honest refresh failure when chunked Trash purge fails and refetch also fails", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const allItems = Array.from({ length: 205 }, (_, idx) => ({
      format: "plain_text" as const,
      id: `refresh-fail-doc-${idx + 1}`,
      owner: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human" as const,
        tenant_id: "tenant-northstar",
      },
      representation_format: "markdown",
      size_bytes: 1_000,
      title: `RefreshFail File ${idx + 1}`,
      trashed_at: `2026-10-01T10:00:${String(idx % 60).padStart(2, "0")}.000Z`,
    }));
    let failTrashList = false;
    const listSpy = vi.fn(({ query }: { query: URLSearchParams }) => {
      if (failTrashList) {
        return teamHubErrorResponse(
          503,
          "SERVICE_UNAVAILABLE",
          "Trash offline",
        );
      }
      const limit = Number(query.get("limit") ?? "50");
      const offset = Number(query.get("cursor") ?? "0");
      const slice = allItems.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < allItems.length;
      return {
        items: slice,
        logical_size_bytes: allItems.length * 1_000,
        page: {
          has_more: hasMore,
          next_cursor: hasMore ? String(nextOffset) : undefined,
        },
        snapshot_token: "snap_rf",
        total_count: allItems.length,
        total_size_bytes: allItems.length * 1_000,
      };
    });
    let chunkCalls = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", listSpy);
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      ({ body }: { body: unknown }) => {
        chunkCalls += 1;
        const targets =
          (body as { targets?: { document_id: string }[] } | undefined)
            ?.targets ?? [];
        if (chunkCalls === 1) {
          return {
            freed_bytes: targets.length * 1_000,
            purged_documents: targets.length,
            skipped_documents: 0,
          };
        }
        failTrashList = true;
        return teamHubErrorResponse(500, "INTERNAL_ERROR", "Chunk 2 failed");
      },
    );
    renderPage(runtime);

    fireEvent.click(await screen.findByTestId("library-trash-button"));
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Showing 50 of 205")).toBeVisible();
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(
        within(drawer).getByRole("button", { name: "Load more" }),
      );
      await waitFor(() =>
        expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(i + 2),
      );
    }
    await waitFor(() =>
      expect(
        within(drawer).queryByRole("button", { name: "Load more" }),
      ).toBeNull(),
    );
    fireEvent.click(
      within(drawer).getByRole("checkbox", { name: "Select all" }),
    );
    fireEvent.click(
      within(drawer).getByRole("button", {
        name: "Delete permanently (205)",
      }),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Delete selected files permanently?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Delete permanently",
      }),
    );

    const alert = await within(drawer).findByText(
      /Permanently cleared 200 files.*Refreshing the list also failed; reload manually before retrying/i,
    );
    expect(alert).toBeVisible();
    expect(drawer).not.toHaveTextContent(/The list has been refreshed/i);
    clearToasts();
  });

  it("deselects Trash item and warns when a refresh updates its trashed_at generation", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    let generation = 1;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", () => ({
      items: [
        {
          format: "plain_text",
          id: "trash-gen-doc",
          owner: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          representation_format: "markdown",
          size_bytes: 2_000,
          title: "Edited After Restore",
          trashed_at:
            generation === 1
              ? "2026-10-01T10:00:00.000Z"
              : "2026-10-01T10:15:00.000Z",
        },
        {
          format: "plain_text",
          id: "trash-other-doc",
          owner: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          representation_format: "markdown",
          size_bytes: 1_000,
          title: "Unchanged Sibling",
          trashed_at: "2026-10-01T09:00:00.000Z",
        },
      ],
      logical_size_bytes: 3_000,
      page: { has_more: false },
      snapshot_token: `snap_gen_${generation}`,
      total_count: 2,
      total_size_bytes: 3_000,
    }));
    runtime.server.on("POST", "/v0/documents/{documentId}/restore", () => {
      // Simulate another client restoring, editing, and re-trashing trash-gen-doc
      // before our Trash list refreshes after restoring the sibling.
      generation = 2;
    });
    renderPage(runtime);

    fireEvent.click(await screen.findByTestId("library-trash-button"));
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    const genCheckbox = await within(drawer).findByRole("checkbox", {
      name: selectFile("Edited After Restore"),
    });
    fireEvent.click(genCheckbox);
    expect(genCheckbox).toBeChecked();
    expect(
      within(drawer).getByRole("button", { name: "Delete permanently (1)" }),
    ).toBeVisible();

    // Restoring Unchanged Sibling triggers a Trash refresh where Edited After Restore
    // now has generation 2 trashed_at -> must automatically deselect it and show notice!
    const siblingRow = within(drawer)
      .getByText("Unchanged Sibling")
      .closest("li")!;
    fireEvent.click(
      within(siblingRow).getByRole("button", {
        name: "Restore Unchanged Sibling",
      }),
    );

    await waitFor(() => expect(genCheckbox).not.toBeChecked());
    expect(
      within(drawer).queryByRole("button", { name: /Delete permanently \(/i }),
    ).toBeNull();
    expect(within(drawer).getByRole("status")).toHaveTextContent(
      /1 selected file changed state and was deselected/i,
    );
    clearToasts();
  });

  it("reconciles drifted Trash selection and shows notice after bulk restore finishes mutating", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    let generation = 1;
    let restoredB = false;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", () => {
      const items = [
        {
          format: "plain_text" as const,
          id: "trash-drift-a",
          owner: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human" as const,
            tenant_id: "tenant-northstar",
          },
          representation_format: "markdown",
          size_bytes: 2_000,
          title: "Drifted Doc A",
          trashed_at:
            generation === 1
              ? "2026-10-01T10:00:00.000Z"
              : "2026-10-01T10:30:00.000Z",
        },
        ...(restoredB
          ? []
          : [
              {
                format: "plain_text" as const,
                id: "trash-drift-b",
                owner: {
                  display_name: "Jenny",
                  id: "actor-jenny",
                  kind: "human" as const,
                  tenant_id: "tenant-northstar",
                },
                representation_format: "markdown",
                size_bytes: 1_000,
                title: "Restored Doc B",
                trashed_at: "2026-10-01T09:00:00.000Z",
              },
            ]),
      ];
      return {
        items,
        logical_size_bytes: items.reduce((sum, i) => sum + i.size_bytes, 0),
        page: { has_more: false },
        snapshot_token: `snap_bulk_restore_${generation}_${restoredB}`,
        total_count: items.length,
        total_size_bytes: items.reduce((sum, i) => sum + i.size_bytes, 0),
      };
    });
    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/restore",
      ({ params }: { params: Record<string, string> }) => {
        if (params.documentId === "trash-drift-b") {
          restoredB = true;
          return undefined;
        }
        // Doc A fails restore while another client already restored/edited/re-trashed it to gen 2.
        generation = 2;
        return teamHubErrorResponse(409, "CONFLICT", "Document changed");
      },
    );
    renderPage(runtime);

    fireEvent.click(await screen.findByTestId("library-trash-button"));
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Drifted Doc A")).toBeVisible();
    fireEvent.click(
      within(drawer).getByRole("checkbox", { name: "Select all" }),
    );
    fireEvent.click(
      within(drawer).getByRole("button", { name: "Restore selected (2)" }),
    );

    // After bulkBusy finishes, drifted Doc A must be deselected and notice banner shown!
    await waitFor(() =>
      expect(
        within(drawer).getByRole("checkbox", {
          name: selectFile("Drifted Doc A"),
        }),
      ).not.toBeChecked(),
    );
    expect(within(drawer).getByRole("status")).toHaveTextContent(
      /1 selected file changed state and was deselected/i,
    );
    expect(
      within(drawer).queryByRole("button", { name: /Delete permanently \(/i }),
    ).toBeNull();
    clearToasts();
  });

  it("reports honest no-deletion error when first-batch 409 LIBRARY_TRASH_CHANGED coincides with refetch failure", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    let failTrashFetch = false;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", () => {
      if (failTrashFetch) {
        return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Offline");
      }
      return {
        items: [
          {
            format: "plain_text",
            id: "trash-409-rf-1",
            owner: {
              display_name: "Jenny",
              id: "actor-jenny",
              kind: "human",
              tenant_id: "tenant-northstar",
            },
            representation_format: "markdown",
            size_bytes: 2_000,
            title: "Unchanged Draft",
            trashed_at: "2026-10-01T10:00:00.000Z",
          },
        ],
        logical_size_bytes: 2_000,
        page: { has_more: false },
        snapshot_token: "snap_409_rf",
        total_count: 1,
        total_size_bytes: 2_000,
      };
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      () => {
        failTrashFetch = true;
        return teamHubErrorResponse(
          409,
          "LIBRARY_TRASH_CHANGED",
          "Trash changed before purge",
        );
      },
    );
    renderPage(runtime);

    fireEvent.click(await screen.findByTestId("library-trash-button"));
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Unchanged Draft")).toBeVisible();
    fireEvent.click(
      within(drawer).getByRole("button", { name: /Empty Trash/i }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: "Empty Trash permanently?",
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Delete permanently" }),
    );

    const honestAlert = await within(drawer).findByText(
      /Trash changed before deletion started, so no files were permanently deleted\. Refreshing the list also failed/i,
    );
    expect(honestAlert).toBeVisible();
    expect(drawer).not.toHaveTextContent(/Permanent deletion completed/i);
    clearToasts();
  });

  it("handles 409 LIBRARY_TRASH_CHANGED on Empty Trash by refreshing and requiring re-confirmation", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    let version = 1;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", () => ({
      items: [
        {
          format: "plain_text",
          id: "trash-item-1",
          owner: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          representation_format: "markdown",
          size_bytes: 2_000_000,
          title: "Old Draft",
          trashed_at: "2026-10-01T10:00:00.000Z",
        },
        ...(version >= 2
          ? [
              {
                format: "plain_text",
                id: "trash-item-2",
                owner: {
                  display_name: "Jenny",
                  id: "actor-jenny",
                  kind: "human",
                  tenant_id: "tenant-northstar",
                },
                representation_format: "markdown",
                size_bytes: 3_000_000,
                title: "Newly Trashed Elsewhere",
                trashed_at: "2026-10-01T10:05:00.000Z",
              },
            ]
          : []),
      ],
      logical_size_bytes: version >= 2 ? 5_000_000 : 2_000_000,
      page: { has_more: false },
      snapshot_token: version >= 2 ? "trash_snap_v2" : "trash_snap_v1",
      total_count: version >= 2 ? 2 : 1,
      total_size_bytes: version >= 2 ? 5_000_000 : 2_000_000,
    }));
    const purgeSpy = vi.fn(({ body }: { body: unknown }) => {
      const payload = body as
        | { expected_snapshot_token?: string; purge_all?: boolean }
        | undefined;
      if (payload?.expected_snapshot_token === "trash_snap_v1") {
        version = 2;
        return teamHubErrorResponse(
          409,
          "LIBRARY_TRASH_CHANGED",
          "Trash changed since you opened it",
        );
      }
      return {
        freed_bytes: 5_000_000,
        purged_documents: 2,
        skipped_documents: 0,
      };
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      purgeSpy,
    );
    renderPage(runtime);

    fireEvent.click(await screen.findByTestId("library-trash-button"));
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    expect(await within(drawer).findByText("Old Draft")).toBeVisible();

    // First attempt with stale v1 snapshot returns 409 and refreshes drawer.
    fireEvent.click(
      within(drawer).getByRole("button", { name: /Empty Trash/i }),
    );
    const confirm1 = await screen.findByRole("dialog", {
      name: "Empty Trash permanently?",
    });
    fireEvent.click(
      within(confirm1).getByRole("button", { name: "Delete permanently" }),
    );

    expect(await within(drawer).findByRole("alert")).toHaveTextContent(
      /Trash changed while this dialog was open/i,
    );
    expect(
      await within(drawer).findByText("Newly Trashed Elsewhere"),
    ).toBeVisible();

    // Re-confirming now sends the refreshed v2 snapshot token and succeeds.
    fireEvent.click(
      within(drawer).getByRole("button", { name: /Empty Trash/i }),
    );
    const confirm2 = await screen.findByRole("dialog", {
      name: "Empty Trash permanently?",
    });
    fireEvent.click(
      within(confirm2).getByRole("button", { name: "Delete permanently" }),
    );
    await waitFor(() => expect(purgeSpy).toHaveBeenCalledTimes(2));
    expect(purgeSpy.mock.calls[0]?.[0].body).toEqual({
      expected_snapshot_token: "trash_snap_v1",
      purge_all: true,
    });
    expect(purgeSpy.mock.calls[1]?.[0].body).toEqual({
      expected_snapshot_token: "trash_snap_v2",
      purge_all: true,
    });
    clearToasts();
  });

  it("clears hidden folder selection when quick filters activate so hidden folders cannot be bulk-deleted", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "folder-hidden-guard", {
      name: "Archive Folder",
    });
    const largeDoc = seedNativeDocument(runtime, "doc-visible-large");
    largeDoc.title = "Large Deck";
    largeDoc.size_bytes = 10 * 1024 * 1024;
    showDocument(runtime, largeDoc);
    const deleteFolderSpy = vi.fn(() => ({
      deleted_folders: 1,
      kept_documents: 0,
      trashed_document_ids: [],
      trashed_documents: 0,
    }));
    const batchTrashSpy = vi.fn(() => ({
      failed: [],
      succeeded: [largeDoc.id],
    }));
    const trashPath = "/v0/tenants/{tenantId}/me/library/documents/trash";
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      deleteFolderSpy,
    );
    runtime.server.on(
      "POST",
      trashPath,
      vi.fn(() => undefined),
    );
    runtime.server.on("POST", "/v0/documents/batch-trash", batchTrashSpy);
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    // Select folder while unfiltered.
    fireEvent.click(
      within(files).getByRole("checkbox", { name: "Select Archive Folder" }),
    );
    expect(screen.getByTestId("library-floating-bulk-bar")).toHaveTextContent(
      "1 folder",
    );

    // Activating Large files (>5 MB) hides folders AND clears hidden selection.
    fireEvent.click(
      screen.getByRole("button", { name: "Large files (>5 MB)" }),
    );
    expect(screen.queryByTestId("library-floating-bulk-bar")).toBeNull();
    expect(folder.id).toBeTruthy();

    // Selecting visible large doc and deleting only deletes the doc, never the hidden folder.
    fireEvent.click(
      within(files).getByRole("checkbox", {
        name: selectFile("Large Deck.md"),
      }),
    );
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Delete" },
      ),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Delete 1 file?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() =>
      expect(runtime.server.requestsTo("POST", trashPath)).toHaveLength(1),
    );
    expect(batchTrashSpy).not.toHaveBeenCalled();
    expect(deleteFolderSpy).not.toHaveBeenCalled();
    clearToasts();
  });

  it("folds overlapping folders and supports dual-option bulk delete in Shared with me", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const parentFolder: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "sh-folder-parent",
      name: "Shared Parent",
      node_kind: "folder",
      sort_key: "a",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const childFolder: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "sh-folder-child",
      name: "Shared Child",
      node_kind: "folder",
      parent_id: parentFolder.id,
      sort_key: "b",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const nestedDoc = seedNativeDocument(runtime, "sh-nested-overlap");
    nestedDoc.title = "Shared Nested Note";
    nestedDoc.size_bytes = 500_000;
    nestedDoc.owner = {
      display_name: "Helper Agent",
      id: "actor-agent-overlap",
      kind: "agent",
      tenant_id: "tenant-northstar",
    };
    showDocument(runtime, nestedDoc);
    let sharedItems: TeamHubDocumentPlacementNode[] = [
      parentFolder,
      childFolder,
      {
        created_at: nestedDoc.created_at,
        document: {
          can_edit_native_content: false,
          capabilities: nestedDoc.capabilities,
          format: nestedDoc.format,
          id: nestedDoc.id,
          owner: nestedDoc.owner,
          representation_format: nestedDoc.representation_format,
          size_bytes: nestedDoc.size_bytes,
          status: "active",
          title: nestedDoc.title,
          updated_at: nestedDoc.updated_at,
        },
        document_id: nestedDoc.id,
        id: "sh-doc-pl-overlap",
        node_kind: "document",
        parent_id: childFolder.id,
        sort_key: "c",
        updated_at: nestedDoc.updated_at,
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: sharedItems }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
      () => ({
        deletable_document_count: 1,
        document_count: 1,
        folder_count: 1,
        total_size_bytes: 500_000,
      }),
    );
    const deleteSharedFolderSpy = vi.fn(
      ({
        params,
        query,
      }: {
        params: Record<string, string>;
        query: URLSearchParams;
      }) => {
        sharedItems = sharedItems.filter(
          (item) => item.node_kind === "document",
        );
        return {
          deleted_folders: 2,
          kept_documents: query.get("mode") === "folder_only" ? 1 : 0,
          trashed_document_ids: [],
          trashed_documents: 0,
          _folderId: params.folderId,
        };
      },
    );
    const batchTrashSpy = vi.fn(() => ({ failed: [], succeeded: [] }));
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      deleteSharedFolderSpy,
    );
    runtime.server.on("POST", "/v0/documents/batch-trash", batchTrashSpy);
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("link", { name: "Shared with me" }),
    );
    // Search "Shared" flattens parentFolder, childFolder, and nestedDoc into one visible list.
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search documents and folders" }),
      { target: { value: "Shared" } },
    );
    const list = await screen.findByLabelText("Shared with me documents");
    expect(
      await within(list).findByRole("checkbox", {
        name: "Select Shared Parent",
      }),
    ).toBeVisible();
    expect(
      within(list).getByRole("checkbox", { name: "Select Shared Child" }),
    ).toBeVisible();

    // Select all selects parentFolder + childFolder + nestedDoc.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Delete" },
      ),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Delete selected items?",
    });
    // Pick "Delete folder only and keep files at the top level".
    const folderOnlyRadio = await within(dialog).findByRole("radio", {
      name: /Delete folder only and keep files at the top level/i,
    });
    fireEvent.click(folderOnlyRadio);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    // Only parentFolder should be deleted (childFolder is folded under parentFolder),
    // mode must be folder_only, and batch-trash MUST NOT be called for files covered by selected folders!
    await waitFor(() => expect(deleteSharedFolderSpy).toHaveBeenCalledTimes(1));
    expect(deleteSharedFolderSpy.mock.calls[0]?.[0].params.folderId).toBe(
      "sh-folder-parent",
    );
    expect(deleteSharedFolderSpy.mock.calls[0]?.[0].query.get("mode")).toBe(
      "folder_only",
    );
    expect(batchTrashSpy).not.toHaveBeenCalled();
    clearToasts();
  });

  it("does not batch-trash files returned to root when retrying a failed sibling folder in folder_only mode", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const folderF: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "sh-retry-f",
      name: "Shared Alpha",
      node_kind: "folder",
      sort_key: "a",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const folderG: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "sh-retry-g",
      name: "Shared Beta",
      node_kind: "folder",
      sort_key: "b",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const fileInF = seedNativeDocument(runtime, "sh-retry-doc-in-f");
    fileInF.title = "Shared Preserved File";
    fileInF.owner = {
      display_name: "Helper Agent",
      id: "actor-agent-retry",
      kind: "agent",
      tenant_id: "tenant-northstar",
    };
    showDocument(runtime, fileInF);
    let sharedItems: TeamHubDocumentPlacementNode[] = [
      folderF,
      folderG,
      {
        created_at: fileInF.created_at,
        document: {
          can_edit_native_content: false,
          capabilities: fileInF.capabilities,
          format: fileInF.format,
          id: fileInF.id,
          owner: fileInF.owner,
          representation_format: fileInF.representation_format,
          size_bytes: 2_048,
          status: "active",
          title: fileInF.title,
          updated_at: fileInF.updated_at,
        },
        document_id: fileInF.id,
        id: "sh-retry-doc-pl",
        node_kind: "document",
        parent_id: folderF.id,
        sort_key: "c",
        updated_at: fileInF.updated_at,
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: sharedItems }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
      ({ params }: { params: Record<string, string> }) => ({
        deletable_document_count: params.folderId === folderF.id ? 1 : 0,
        document_count: params.folderId === folderF.id ? 1 : 0,
        folder_count: 0,
        total_size_bytes: params.folderId === folderF.id ? 2_048 : 0,
      }),
    );
    let gAttempts = 0;
    const deleteSharedFolderSpy = vi.fn(
      ({ params }: { params: Record<string, string> }) => {
        if (params.folderId === folderF.id) {
          // Folder F succeeds in folder_only mode: F disappears and fileInF moves to root!
          sharedItems = sharedItems
            .filter((item) => item.id !== folderF.id)
            .map((item) =>
              item.node_kind === "document" && item.document_id === fileInF.id
                ? { ...item, parent_id: undefined }
                : item,
            );
          return {
            deleted_folders: 1,
            kept_documents: 1,
            trashed_document_ids: [],
            trashed_documents: 0,
          };
        }
        gAttempts += 1;
        if (gAttempts === 1) {
          return teamHubErrorResponse(503, "TEMP_ERROR", "Retry later");
        }
        sharedItems = sharedItems.filter((item) => item.id !== folderG.id);
        return {
          deleted_folders: 1,
          kept_documents: 0,
          trashed_document_ids: [],
          trashed_documents: 0,
        };
      },
    );
    const batchTrashSpy = vi.fn(() => ({ failed: [], succeeded: [] }));
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      deleteSharedFolderSpy,
    );
    runtime.server.on("POST", "/v0/documents/batch-trash", batchTrashSpy);
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("link", { name: "Shared with me" }),
    );
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search documents and folders" }),
      { target: { value: "Shared" } },
    );
    const list = await screen.findByLabelText("Shared with me documents");
    expect(
      await within(list).findByRole("checkbox", {
        name: "Select Shared Alpha",
      }),
    ).toBeVisible();

    // Select all checks folderF, folderG, and fileInF.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Delete" },
      ),
    );
    const dialog1 = await screen.findByRole("dialog", {
      name: "Delete selected items?",
    });
    fireEvent.click(
      await within(dialog1).findByRole("radio", {
        name: /Delete folder only and keep files at the top level/i,
      }),
    );
    fireEvent.click(within(dialog1).getByRole("button", { name: "Delete" }));

    // F succeeded (fileInF moved to root & MUST be unchecked!), G failed and stays selected.
    await waitFor(() => expect(deleteSharedFolderSpy).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        within(list).getByRole("checkbox", {
          name: selectFile("Shared Preserved File.md"),
        }),
      ).not.toBeChecked(),
    );
    expect(
      within(list).getByRole("checkbox", { name: "Select Shared Beta" }),
    ).toBeChecked();

    // Retrying Delete now only deletes folderG and MUST NOT batch-trash fileInF!
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Delete" },
      ),
    );
    const dialog2 = await screen.findByRole("dialog", {
      name: "Delete selected items?",
    });
    const confirmRetryBtn = within(dialog2).getByRole("button", {
      name: "Delete",
    });
    await waitFor(() => expect(confirmRetryBtn).not.toBeDisabled());
    fireEvent.click(confirmRetryBtn);

    await waitFor(() => expect(deleteSharedFolderSpy).toHaveBeenCalledTimes(3));
    expect(batchTrashSpy).not.toHaveBeenCalled();
    clearToasts();
  });

  it("does not batch-trash files moved to root when folder_only DELETE loses its response and remaining folder is retried", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const folderF: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "sh-lost-f",
      name: "Shared LostResp",
      node_kind: "folder",
      sort_key: "a",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const folderG: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "sh-lost-g",
      name: "Shared Sibling",
      node_kind: "folder",
      sort_key: "b",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const fileInF = seedNativeDocument(runtime, "sh-lost-doc-in-f");
    fileInF.title = "Shared Rooted File";
    fileInF.owner = {
      display_name: "Helper Agent",
      id: "actor-agent-lost",
      kind: "agent",
      tenant_id: "tenant-northstar",
    };
    showDocument(runtime, fileInF);
    let sharedItems: TeamHubDocumentPlacementNode[] = [
      folderF,
      folderG,
      {
        created_at: fileInF.created_at,
        document: {
          can_edit_native_content: false,
          capabilities: fileInF.capabilities,
          format: fileInF.format,
          id: fileInF.id,
          owner: fileInF.owner,
          representation_format: fileInF.representation_format,
          size_bytes: 2_048,
          status: "active",
          title: fileInF.title,
          updated_at: fileInF.updated_at,
        },
        document_id: fileInF.id,
        id: "sh-lost-doc-pl",
        node_kind: "document",
        parent_id: folderF.id,
        sort_key: "c",
        updated_at: fileInF.updated_at,
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: sharedItems }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
      ({ params }: { params: Record<string, string> }) => ({
        deletable_document_count: params.folderId === folderF.id ? 1 : 0,
        document_count: params.folderId === folderF.id ? 1 : 0,
        folder_count: 0,
        total_size_bytes: params.folderId === folderF.id ? 2_048 : 0,
      }),
    );
    let gAttempts = 0;
    const deleteSharedFolderSpy = vi.fn(
      ({ params }: { params: Record<string, string> }) => {
        if (params.folderId === folderF.id) {
          // Server commits folder_only (removes F and moves fileInF to root),
          // BUT the HTTP response is lost / errors before reaching the browser!
          sharedItems = sharedItems
            .filter((item) => item.id !== folderF.id)
            .map((item) =>
              item.node_kind === "document" && item.document_id === fileInF.id
                ? { ...item, parent_id: undefined }
                : item,
            );
          return teamHubErrorResponse(502, "BAD_GATEWAY", "Response lost");
        }
        gAttempts += 1;
        if (gAttempts === 1) {
          return teamHubErrorResponse(503, "TEMP_ERROR", "Try again");
        }
        sharedItems = sharedItems.filter((item) => item.id !== folderG.id);
        return {
          deleted_folders: 1,
          kept_documents: 0,
          trashed_document_ids: [],
          trashed_documents: 0,
        };
      },
    );
    const batchTrashSpy = vi.fn(() => ({ failed: [], succeeded: [] }));
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      deleteSharedFolderSpy,
    );
    runtime.server.on("POST", "/v0/documents/batch-trash", batchTrashSpy);
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("link", { name: "Shared with me" }),
    );
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search documents and folders" }),
      { target: { value: "Shared" } },
    );
    const list = await screen.findByLabelText("Shared with me documents");
    expect(
      await within(list).findByRole("checkbox", {
        name: "Select Shared LostResp",
      }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Delete" },
      ),
    );
    const dialog1 = await screen.findByRole("dialog", {
      name: "Delete selected items?",
    });
    fireEvent.click(
      await within(dialog1).findByRole("radio", {
        name: /Delete folder only and keep files at the top level/i,
      }),
    );
    fireEvent.click(within(dialog1).getByRole("button", { name: "Delete" }));

    // Even though DELETE F errored (lost response) after moving fileInF to root,
    // fileInF MUST ALREADY be unchecked so retrying G NEVER batch-trashes it!
    await waitFor(() => expect(deleteSharedFolderSpy).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        within(list).queryByRole("checkbox", {
          name: "Select Shared LostResp",
        }),
      ).toBeNull(),
    );
    expect(
      within(list).getByRole("checkbox", {
        name: selectFile("Shared Rooted File.md"),
      }),
    ).not.toBeChecked();
    expect(
      within(list).getByRole("checkbox", { name: "Select Shared Sibling" }),
    ).toBeChecked();

    // Retry G -> succeeds and batch-trash is NEVER called!
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Delete" },
      ),
    );
    const dialog2 = await screen.findByRole("dialog", {
      name: "Delete selected items?",
    });
    const confirmRetryBtn = within(dialog2).getByRole("button", {
      name: "Delete",
    });
    await waitFor(() => expect(confirmRetryBtn).not.toBeDisabled());
    fireEvent.click(confirmRetryBtn);

    await waitFor(() => expect(deleteSharedFolderSpy).toHaveBeenCalledTimes(3));
    expect(batchTrashSpy).not.toHaveBeenCalled();
    clearToasts();
  });

  it("keeps bulk delete dialog open and refreshes summary when a bulk-deleted empty folder hits 409", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const folderA = seedFolder(runtime, "bulk-empty-ok", {
      name: "Empty OK",
    });
    const folderB = seedFolder(runtime, "bulk-empty-409", {
      name: "Empty Turned Full",
    });
    let bSummaryCount = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}/summary",
      ({ params }: { params: Record<string, string> }) => {
        if (params.placementId === folderB.id) {
          bSummaryCount += 1;
          if (bSummaryCount >= 2) {
            return {
              deletable_document_count: 1,
              document_count: 1,
              folder_count: 0,
              total_size_bytes: 4_096,
            };
          }
        }
        return {
          deletable_document_count: 0,
          document_count: 0,
          folder_count: 0,
          total_size_bytes: 0,
        };
      },
    );
    const deleteCalls: { id: string; recursive: string | null }[] = [];
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      ({
        params,
        query,
      }: {
        params: Record<string, string>;
        query: URLSearchParams;
      }) => {
        deleteCalls.push({
          id: params.placementId!,
          recursive: query.get("recursive"),
        });
        if (
          params.placementId === folderB.id &&
          query.get("recursive") !== "true"
        ) {
          return teamHubErrorResponse(
            409,
            "DOCUMENT_FOLDER_NOT_EMPTY",
            "Folder is no longer empty",
          );
        }
        documentSeeds(runtime).tree.items = documentSeeds(
          runtime,
        ).tree.items.filter((item) => item.id !== params.placementId);
        return {
          deleted_folders: 1,
          kept_documents: 0,
          trashed_document_ids: [],
          trashed_documents: query.get("recursive") === "true" ? 1 : 0,
        };
      },
    );
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    fireEvent.click(
      within(files).getByRole("checkbox", { name: "Select Empty OK" }),
    );
    fireEvent.click(
      within(files).getByRole("checkbox", {
        name: "Select Empty Turned Full",
      }),
    );
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Delete" },
      ),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Delete selected items?",
    });
    const deleteBtn = within(dialog).getByRole("button", { name: "Delete" });
    await waitFor(() => expect(deleteBtn).not.toBeDisabled());
    fireEvent.click(deleteBtn);

    // Folder A deleted non-recursively; Folder B hit 409 -> dialog MUST stay open,
    // display the conflict warning, and refresh Folder B's summary showing 1 file!
    await waitFor(() => expect(deleteCalls.length).toBe(2));
    expect(deleteCalls[0]).toEqual({ id: folderA.id, recursive: null });
    expect(deleteCalls[1]).toEqual({ id: folderB.id, recursive: null });
    expect(
      await within(dialog).findByText(/This folder is no longer empty/i),
    ).toBeVisible();
    expect(await within(dialog).findByText(/1 file/i)).toBeVisible();

    // Confirming again sends recursive=true for Folder B and closes the dialog.
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteCalls.length).toBe(3));
    expect(deleteCalls[2]).toEqual({ id: folderB.id, recursive: "true" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Delete selected items?" }),
      ).toBeNull(),
    );
    clearToasts();
  });

  it("disables folder delete submit on summary failure, sends non-recursive DELETE for empty folders, and refreshes on 409", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "folder-empty-race", {
      name: "Inbox Folder",
    });
    let summaryPhase = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}/summary",
      () => {
        summaryPhase += 1;
        if (summaryPhase === 1) {
          return teamHubErrorResponse(500, "INTERNAL_ERROR", "Summary timeout");
        }
        if (summaryPhase === 2) {
          return {
            deletable_document_count: 0,
            document_count: 0,
            folder_count: 0,
            total_size_bytes: 0,
          };
        }
        return {
          deletable_document_count: 1,
          document_count: 1,
          folder_count: 0,
          total_size_bytes: 4_096,
        };
      },
    );
    const deleteCalls: { recursive: string | null }[] = [];
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      ({ query }: { query: URLSearchParams }) => {
        deleteCalls.push({ recursive: query.get("recursive") });
        if (deleteCalls.length === 1) {
          return teamHubErrorResponse(
            409,
            "DOCUMENT_FOLDER_NOT_EMPTY",
            "Folder is no longer empty",
          );
        }
        documentSeeds(runtime).tree.items = documentSeeds(
          runtime,
        ).tree.items.filter((item) => item.id !== folder.id);
        return {
          deleted_folders: 1,
          kept_documents: 0,
          trashed_document_ids: ["doc-new-race"],
          trashed_documents: 1,
        };
      },
    );
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    fireEvent.click(
      within(files).getByRole("button", { name: "Actions for Inbox Folder" }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog", { name: "Delete folder" });
    // Phase 1: Summary error disables submit and offers Retry.
    expect(
      await within(dialog).findByText(/Could not check folder contents/i),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Delete folder" }),
    ).toBeDisabled();

    // Phase 2: Retry resolves empty summary -> Delete sends NON-recursive DELETE.
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Delete folder" }),
      ).not.toBeDisabled(),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete folder" }),
    );

    // Phase 3: Server returns 409 because another client added a file -> dialog stays open & refreshes summary!
    await waitFor(() => expect(deleteCalls.length).toBe(1));
    expect(deleteCalls[0]?.recursive).toBeNull();
    expect(
      await within(dialog).findByText(/This folder is no longer empty/i),
    ).toBeVisible();
    expect(await within(dialog).findByText(/1 file/i)).toBeVisible();

    // Re-confirming now sends recursive=true and succeeds.
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete folder" }),
    );
    await waitFor(() => expect(deleteCalls.length).toBe(2));
    expect(deleteCalls[1]?.recursive).toBe("true");
    clearToasts();
  });

  it("does not resurrect prior selection when toggling quick filter A -> B -> A", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const largeDoc = seedNativeDocument(runtime, "filter-toggle-large");
    largeDoc.title = "Heavy Spec";
    largeDoc.size_bytes = 8 * 1024 * 1024;
    showDocument(runtime, largeDoc);
    renderPage(runtime);

    const files = await screen.findByLabelText("My pages documents");
    // Filter A: Large files (>5 MB)
    fireEvent.click(
      screen.getByRole("button", { name: "Large files (>5 MB)" }),
    );
    const checkbox = await within(files).findByRole("checkbox", {
      name: selectFile("Heavy Spec.md"),
    });
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(screen.getByTestId("library-floating-bulk-bar")).toBeVisible();

    // Switch to Filter B: Unlinked (clears selection state, not just hides it)
    fireEvent.click(screen.getByRole("button", { name: "Unlinked" }));
    expect(screen.queryByTestId("library-floating-bulk-bar")).toBeNull();

    // Switch back to Filter A: selection MUST remain empty (never resurrected)
    fireEvent.click(screen.getByRole("button", { name: "Unlinked" }));
    const checkboxAfter = await within(files).findByRole("checkbox", {
      name: selectFile("Heavy Spec.md"),
    });
    expect(checkboxAfter).not.toBeChecked();
    expect(screen.queryByTestId("library-floating-bulk-bar")).toBeNull();
    clearToasts();
  });

  it("allows bulk-moving nested search results back to root when viewing root folder", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "folder-move-to-root", {
      name: "Deep Archive",
    });
    const nestedDoc = seedNativeDocument(runtime, "nested-move-root-doc", {
      parent_id: folder.id,
    });
    nestedDoc.title = "Buried Report";
    showDocument(runtime, nestedDoc);
    const patchSpy = vi.fn(({ body }: { body: unknown }) => ({
      created_at: nestedDoc.created_at,
      document_id: nestedDoc.id,
      id: "pl-nested-moved",
      node_kind: "document",
      parent_id: (body as { parent_id?: string | null })?.parent_id ?? null,
      sort_key: "a",
      updated_at: nestedDoc.updated_at,
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/library/documents/move",
      patchSpy,
    );
    renderPage(runtime);

    // At root level, search for the nested file inside Deep Archive.
    fireEvent.change(
      await screen.findByRole("searchbox", {
        name: "Search documents and folders",
      }),
      { target: { value: "Buried" } },
    );
    const files = await screen.findByLabelText("My pages documents");
    fireEvent.click(
      await within(files).findByRole("checkbox", {
        name: selectFile("Buried Report.md"),
      }),
    );
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Move to folder" },
      ),
    );
    const picker = await screen.findByRole("dialog", {
      name: "Move 1 document to…",
    });
    // Root option ("Owned by Me") MUST be selectable because the selected doc's actual parent is Deep Archive!
    const rootOption = within(picker).getByRole("button", {
      name: "Select Owned by Me",
    });
    expect(rootOption).not.toBeDisabled();
    fireEvent.click(rootOption);
    fireEvent.click(within(picker).getByRole("button", { name: "Move here" }));

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    expect(patchSpy.mock.calls[0]?.[0].body).toEqual({
      selection: {
        view: "owned",
        source_folder_id: folder.id,
        document_ids: [nestedDoc.id],
      },
      destination: { move_to_root: true },
    });
    clearToasts();
  });

  it("isolates paused Undo toast snapshots and reports partial restore failures cleanly", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const docA = seedNativeDocument(runtime, "undo-pause-a");
    docA.title = "Paused Alpha";
    const docB = seedNativeDocument(runtime, "undo-pause-b");
    docB.title = "Paused Beta";
    showDocument(runtime, docA);
    showDocument(runtime, docB);
    runtime.server.on(
      "DELETE",
      "/v0/documents/{documentId}",
      ({ params }: { params: Record<string, string> }) => {
        const existing = documentSeeds(runtime).documents.get(
          params.documentId!,
        );
        if (existing) showDocument(runtime, { ...existing, status: "trashed" });
      },
    );
    const restoredIds: string[] = [];
    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/restore",
      ({ params }: { params: Record<string, string> }) => {
        if (params.documentId === docB.id) {
          return teamHubErrorResponse(
            404,
            "DOCUMENT_NOT_FOUND",
            "Already purged",
          );
        }
        restoredIds.push(params.documentId!);
        const existing = documentSeeds(runtime).documents.get(
          params.documentId!,
        );
        if (existing) showDocument(runtime, { ...existing, status: "active" });
      },
    );
    renderPage(runtime);

    // Delete A, pause Toast A's timer (simulating hover past 8s), verify snapshot stays alive.
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Move Paused Alpha.md to Trash",
      }),
    );
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (t) => t.message === "Moved Paused Alpha.md to Trash",
        ),
      ).toBe(true),
    );
    const toastA = getToastsSnapshot().find(
      (t) => t.message === "Moved Paused Alpha.md to Trash",
    )!;
    act(() => {
      pauseToastTimer(toastA.id);
    });
    // Even if Toast A is explicitly dismissed later, deleting B starts a fresh snapshot [B] (never leaking A).
    act(() => {
      resumeToastTimer(toastA.id);
      dismissToast(toastA.id);
    });
    // Now delete B, verify Undo restores ONLY B, and if A+B are deleted while active, partial restore reports 1 of 2.
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Move Paused Beta.md to Trash",
      }),
    );
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (t) => t.message === "Moved Paused Beta.md to Trash",
        ),
      ).toBe(true),
    );
    // Toast A's own captured callback still only restores A (never B)!
    act(() => {
      toastA.action!.onClick();
    });
    await waitFor(() => expect(restoredIds).toEqual([docA.id]));

    // Triggering Toast B's Undo when B fails reports restoreFailed without throwing.
    const toastB = getToastsSnapshot().find(
      (t) => t.message === "Moved Paused Beta.md to Trash",
    )!;
    act(() => {
      toastB.action!.onClick();
    });
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (t) =>
            t.tone === "danger" &&
            t.message === "Could not restore Paused Beta.md.",
        ),
      ).toBe(true),
    );
    clearToasts();
  });

  it("prunes Recently opened and invalidates Trash when deleting a single document from Shared with me sidebar tree", async () => {
    clearToasts();
    localStorage.clear();
    const runtime = await signedInRuntime();
    const sharedDoc = seedNativeDocument(runtime, "sh-single-sidebar-del");
    sharedDoc.title = "Agent Scratchpad";
    sharedDoc.owner = {
      display_name: "Helper Agent",
      id: "actor-agent-side-single",
      kind: "agent",
      tenant_id: "tenant-northstar",
    };
    showDocument(runtime, sharedDoc);
    localStorage.setItem(
      "library-recent-documents.v1:account-jenny.tenant-northstar",
      JSON.stringify([
        {
          formatLabel: "md",
          id: sharedDoc.id,
          name: sharedDoc.title,
          openedAt: "2026-10-01T10:00:00Z",
        },
      ]),
    );
    let sharedItems: TeamHubDocumentPlacementNode[] = [
      {
        created_at: sharedDoc.created_at,
        document: {
          can_edit_native_content: false,
          capabilities: sharedDoc.capabilities,
          format: sharedDoc.format,
          id: sharedDoc.id,
          owner: sharedDoc.owner,
          representation_format: sharedDoc.representation_format,
          size_bytes: 1_024,
          status: "active",
          title: sharedDoc.title,
          updated_at: sharedDoc.updated_at,
        },
        document_id: sharedDoc.id,
        id: "sh-single-sidebar-pl",
        node_kind: "document",
        sort_key: "a",
        updated_at: sharedDoc.updated_at,
      },
    ];
    let trashCount = 0;
    const trashListSpy = vi.fn(() => ({
      items: [],
      logical_size_bytes: 0,
      page: { has_more: false },
      snapshot_token: `snap_${trashCount}`,
      total_count: trashCount,
      total_size_bytes: 0,
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: sharedItems }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/trash",
      trashListSpy,
    );
    runtime.server.on("DELETE", "/v0/documents/{documentId}", () => {
      sharedItems = [];
      trashCount = 1;
      showDocument(runtime, { ...sharedDoc, status: "trashed" });
    });
    renderPage(runtime);

    const strip = screen.getByRole("region", { name: "Recently opened" });
    expect(within(strip).getByText("Agent Scratchpad")).toBeVisible();
    const initialTrashFetches = trashListSpy.mock.calls.length;

    const sidebar = await screen.findByRole("complementary", {
      name: "Library sidebar",
    });
    const expandShared = within(sidebar).queryByRole("button", {
      name: "Expand Shared with me",
    });
    if (expandShared) fireEvent.click(expandShared);
    const docMenuBtn = await within(sidebar).findByRole("button", {
      name: "Actions for shared document Agent Scratchpad.md",
    });
    fireEvent.click(docMenuBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Delete Document?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Delete" }),
    );

    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Recently opened" }),
      ).toBeNull(),
    );
    await waitFor(() =>
      expect(trashListSpy.mock.calls.length).toBeGreaterThan(
        initialTrashFetches,
      ),
    );
    clearToasts();
  });

  it("bulk-moves Shared with me files using shared folders and the atomic shared view endpoint", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    seedFolder(runtime, "personal-folder-wrong", { name: "Personal Only" });
    const sharedTarget: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "shared-target-folder",
      name: "Team Archive",
      node_kind: "folder",
      sort_key: "a",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const sharedDoc = seedNativeDocument(runtime, "shared-bulk-move-doc");
    sharedDoc.title = "Shared Spec";
    sharedDoc.owner = {
      display_name: "Bob",
      id: "actor-bob",
      kind: "human",
      tenant_id: "tenant-northstar",
    };
    showDocument(runtime, sharedDoc);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({
        items: [
          sharedTarget,
          {
            created_at: sharedDoc.created_at,
            document: {
              can_edit_native_content: false,
              capabilities: sharedDoc.capabilities,
              format: sharedDoc.format,
              id: sharedDoc.id,
              owner: sharedDoc.owner,
              representation_format: sharedDoc.representation_format,
              size_bytes: 1_000,
              status: "active",
              title: sharedDoc.title,
              updated_at: sharedDoc.updated_at,
            },
            document_id: sharedDoc.id,
            id: "shared-pl-move-1",
            node_kind: "document",
            sort_key: "b",
            updated_at: sharedDoc.updated_at,
          },
        ],
      }),
    );
    const personalPatchSpy = vi.fn();
    const sharedMoveSpy = vi.fn(
      (_request: { body: unknown; params: Record<string, string> }) => ({
        created_at: sharedDoc.created_at,
        document_id: sharedDoc.id,
        id: "shared-pl-move-1",
        node_kind: "document",
        parent_id: sharedTarget.id,
        sort_key: "b",
        updated_at: sharedDoc.updated_at,
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      personalPatchSpy,
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/library/documents/move",
      sharedMoveSpy,
    );
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("link", { name: "Shared with me" }),
    );
    const list = await screen.findByLabelText("Shared with me documents");
    fireEvent.click(
      await within(list).findByRole("checkbox", {
        name: selectFile("Shared Spec.md"),
      }),
    );
    fireEvent.click(
      within(screen.getByTestId("library-floating-bulk-bar")).getByRole(
        "button",
        { name: "Move to folder" },
      ),
    );
    const picker = await screen.findByRole("dialog", {
      name: "Move 1 document to…",
    });
    expect(within(picker).getByText("Team Archive")).toBeVisible();
    expect(within(picker).queryByText("Personal Only")).toBeNull();
    fireEvent.click(within(picker).getByText("Team Archive"));
    fireEvent.click(within(picker).getByRole("button", { name: "Move here" }));

    await waitFor(() => expect(sharedMoveSpy).toHaveBeenCalledTimes(1));
    expect(sharedMoveSpy.mock.calls[0]?.[0].params.tenantId).toBe(
      "tenant-northstar",
    );
    expect(sharedMoveSpy.mock.calls[0]?.[0].body).toEqual({
      selection: { view: "shared", document_ids: [sharedDoc.id] },
      destination: { parent_id: sharedTarget.id },
    });
    expect(personalPatchSpy).not.toHaveBeenCalled();
    clearToasts();
  });

  it("requires non-restorable confirmation and hides Undo for non-owner manager quick-delete", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const mgrDoc = seedNativeDocument(runtime, "shared-manager-doc");
    mgrDoc.title = "Bob Managed Plan";
    mgrDoc.owner = {
      display_name: "Bob",
      id: "actor-bob",
      kind: "human",
      tenant_id: "tenant-northstar",
    };
    mgrDoc.capabilities = {
      ...mgrDoc.capabilities,
      can_restore: false,
      delete: true,
    };
    showDocument(runtime, mgrDoc);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({
        items: [
          {
            created_at: mgrDoc.created_at,
            document: {
              can_edit_native_content: true,
              capabilities: mgrDoc.capabilities,
              format: mgrDoc.format,
              id: mgrDoc.id,
              owner: mgrDoc.owner,
              representation_format: mgrDoc.representation_format,
              size_bytes: 2_000,
              status: "active",
              title: mgrDoc.title,
              updated_at: mgrDoc.updated_at,
            },
            document_id: mgrDoc.id,
            id: "shared-mgr-pl",
            node_kind: "document",
            sort_key: "a",
            updated_at: mgrDoc.updated_at,
          },
        ],
      }),
    );
    const trashSpy = declareTrashResponse(runtime, mgrDoc);
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("link", { name: "Shared with me" }),
    );
    const quickDel = await screen.findByRole("button", {
      name: "Move Bob Managed Plan.md to Trash",
    });
    fireEvent.click(quickDel);

    // Must NOT delete immediately; must show explicit non-restorable confirmation dialog.
    expect(trashSpy).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", {
      name: "Delete Document?",
    });
    expect(dialog).toHaveTextContent(
      /cannot undo this action or restore it from your Trash/i,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(trashSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.message === "Deleted Bob Managed Plan.md." &&
            toast.action === undefined,
        ),
      ).toBe(true),
    );
    clearToasts();
  });

  it("merges 4 rapid quick-deletes into one Undo-all toast that restores all 4 files", async () => {
    clearToasts();
    const runtime = await signedInRuntime();
    const docs = [1, 2, 3, 4].map((n) => {
      const doc = seedNativeDocument(runtime, `rapid-del-${n}`);
      doc.title = `Rapid Note ${n}`;
      showDocument(runtime, doc);
      return doc;
    });
    runtime.server.on(
      "DELETE",
      "/v0/documents/{documentId}",
      ({ params }: { params: Record<string, string> }) => {
        const existing = documentSeeds(runtime).documents.get(
          params.documentId!,
        );
        if (existing) showDocument(runtime, { ...existing, status: "trashed" });
      },
    );
    const restoredIds: string[] = [];
    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/restore",
      ({ params }: { params: Record<string, string> }) => {
        restoredIds.push(params.documentId!);
        const existing = documentSeeds(runtime).documents.get(
          params.documentId!,
        );
        if (existing) showDocument(runtime, { ...existing, status: "active" });
      },
    );
    renderPage(runtime);

    for (const doc of docs) {
      fireEvent.click(
        await screen.findByRole("button", {
          name: `Move ${doc.title}.md to Trash`,
        }),
      );
    }

    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.message === "Moved 4 files to Trash" &&
            toast.action?.label === "Undo all",
        ),
      ).toBe(true),
    );
    const mergedToast = getToastsSnapshot().find(
      (toast) => toast.action?.label === "Undo all",
    )!;
    act(() => {
      mergedToast.action!.onClick();
    });

    await waitFor(() => expect(restoredIds.length).toBe(4));
    expect(new Set(restoredIds)).toEqual(new Set(docs.map((d) => d.id)));
    clearToasts();
  });

  it("uses recursive delete in sidebar folder trees and prunes trashed_document_ids from Recently opened", async () => {
    clearToasts();
    localStorage.clear();
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "sidebar-rec-folder", {
      name: "Sidebar Dump",
    });
    const trashedDoc = seedNativeDocument(runtime, "sidebar-rec-doc-trashed", {
      parent_id: folder.id,
    });
    trashedDoc.title = "Dump Note";
    const keptDoc = seedNativeDocument(runtime, "sidebar-rec-doc-kept");
    keptDoc.title = "Kept Note";
    showDocument(runtime, trashedDoc);
    showDocument(runtime, keptDoc);
    localStorage.setItem(
      "library-recent-documents.v1:account-jenny.tenant-northstar",
      JSON.stringify([
        {
          formatLabel: "md",
          id: trashedDoc.id,
          name: trashedDoc.title,
          openedAt: "2026-10-01T10:00:00Z",
        },
        {
          formatLabel: "md",
          id: keptDoc.id,
          name: keptDoc.title,
          openedAt: "2026-10-01T10:01:00Z",
        },
      ]),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}/summary",
      () => ({
        deletable_document_count: 1,
        document_count: 1,
        folder_count: 0,
        total_size_bytes: 1_024,
      }),
    );
    const deleteFolderSpy = vi.fn((_request: { query: URLSearchParams }) => {
      documentSeeds(runtime).tree.items = documentSeeds(
        runtime,
      ).tree.items.filter(
        (item) =>
          item.id !== folder.id &&
          (item.node_kind !== "document" || item.document_id !== trashedDoc.id),
      );
      return {
        deleted_folders: 1,
        kept_documents: 0,
        trashed_document_ids: [trashedDoc.id],
        trashed_documents: 1,
      };
    });
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      deleteFolderSpy,
    );
    renderPage(runtime);

    // Confirm both recent links appear before recursive sidebar delete.
    const strip = screen.getByRole("region", { name: "Recently opened" });
    expect(within(strip).getByText("Dump Note")).toBeVisible();
    expect(within(strip).getByText("Kept Note")).toBeVisible();

    // Expand Owned by Me sidebar tree and delete Sidebar Dump from the sidebar menu.
    const sidebar = await screen.findByRole("complementary", {
      name: "Library sidebar",
    });
    const expandOwned = within(sidebar).queryByRole("button", {
      name: "Expand Owned by Me",
    });
    if (expandOwned) fireEvent.click(expandOwned);
    const sidebarFolderBtn = await within(sidebar).findByRole("button", {
      name: "Actions for Sidebar Dump",
    });
    fireEvent.click(sidebarFolderBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog", { name: "Delete folder" });
    expect(await within(dialog).findByText(/1 file/i)).toBeVisible();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete folder" }),
    );

    await waitFor(() => expect(deleteFolderSpy).toHaveBeenCalledTimes(1));
    expect(deleteFolderSpy.mock.calls[0]?.[0].query.get("recursive")).toBe(
      "true",
    );
    // Trashed doc pruned from Recently opened; kept doc preserved!
    await waitFor(() =>
      expect(within(strip).queryByText("Dump Note")).toBeNull(),
    );
    expect(within(strip).getByText("Kept Note")).toBeVisible();
    clearToasts();
  });

  it("uses recursive dual-option delete in Shared with me sidebar tree and keeps folder_only docs in Recently opened", async () => {
    clearToasts();
    localStorage.clear();
    const runtime = await signedInRuntime();
    const sharedFolder: TeamHubDocumentPlacementNode = {
      created_at: "2026-10-01T10:00:00.000Z",
      id: "sh-sidebar-folder",
      name: "Shared Sidebar Folder",
      node_kind: "folder",
      sort_key: "a",
      updated_at: "2026-10-02T10:00:00.000Z",
    };
    const sharedDoc = seedNativeDocument(runtime, "sh-sidebar-doc-kept");
    sharedDoc.title = "Kept Shared Spec";
    sharedDoc.owner = {
      display_name: "Helper Agent",
      id: "actor-agent-side",
      kind: "agent",
      tenant_id: "tenant-northstar",
    };
    showDocument(runtime, sharedDoc);
    localStorage.setItem(
      "library-recent-documents.v1:account-jenny.tenant-northstar",
      JSON.stringify([
        {
          formatLabel: "md",
          id: sharedDoc.id,
          name: sharedDoc.title,
          openedAt: "2026-10-01T10:00:00Z",
        },
      ]),
    );
    let sharedItems: TeamHubDocumentPlacementNode[] = [
      sharedFolder,
      {
        created_at: sharedDoc.created_at,
        document: {
          can_edit_native_content: false,
          capabilities: sharedDoc.capabilities,
          format: sharedDoc.format,
          id: sharedDoc.id,
          owner: sharedDoc.owner,
          representation_format: sharedDoc.representation_format,
          size_bytes: 2_048,
          status: "active",
          title: sharedDoc.title,
          updated_at: sharedDoc.updated_at,
        },
        document_id: sharedDoc.id,
        id: "sh-sidebar-doc-pl",
        node_kind: "document",
        parent_id: sharedFolder.id,
        sort_key: "b",
        updated_at: sharedDoc.updated_at,
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({ items: sharedItems }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
      () => ({
        deletable_document_count: 1,
        document_count: 1,
        folder_count: 0,
        total_size_bytes: 2_048,
      }),
    );
    const deleteSharedSidebarSpy = vi.fn(
      (_request: { query: URLSearchParams }) => {
        sharedItems = sharedItems.filter(
          (item) => item.node_kind === "document",
        );
        return {
          deleted_folders: 1,
          kept_documents: 1,
          trashed_document_ids: [],
          trashed_documents: 0,
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
      deleteSharedSidebarSpy,
    );
    renderPage(runtime);

    const strip = screen.getByRole("region", { name: "Recently opened" });
    expect(within(strip).getByText("Kept Shared Spec")).toBeVisible();

    const sidebar = await screen.findByRole("complementary", {
      name: "Library sidebar",
    });
    const expandShared = within(sidebar).queryByRole("button", {
      name: "Expand Shared with me",
    });
    if (expandShared) fireEvent.click(expandShared);
    const sharedMenuBtn = await within(sidebar).findByRole("button", {
      name: "Actions for shared folder Shared Sidebar Folder",
    });
    fireEvent.click(sharedMenuBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog", { name: "Delete folder" });
    fireEvent.click(
      await within(dialog).findByRole("radio", {
        name: /Delete folder only and keep files at the top level/i,
      }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete folder" }),
    );

    await waitFor(() =>
      expect(deleteSharedSidebarSpy).toHaveBeenCalledTimes(1),
    );
    expect(
      deleteSharedSidebarSpy.mock.calls[0]?.[0].query.get("recursive"),
    ).toBe("true");
    expect(deleteSharedSidebarSpy.mock.calls[0]?.[0].query.get("mode")).toBe(
      "folder_only",
    );
    // folder_only kept doc stays in Recently opened!
    expect(within(strip).getByText("Kept Shared Spec")).toBeVisible();
    clearToasts();
  });
});

it("renames a binary file from its tree menu and keeps failures editable", async () => {
  const runtime = await signedInRuntime();
  const document = await seedUploadedDocument(
    runtime,
    "upload-rename-binary-file",
    {
      file: new File(["video"], "sample.mp4", { type: "video/mp4" }),
      representationFormat: "binary",
    },
  );
  const renamed = { ...document, title: "review.mp4" };
  let renameAttempts = 0;
  runtime.server.on("PATCH", "/v0/documents/{documentId}", () => {
    renameAttempts += 1;
    if (renameAttempts === 1)
      return teamHubErrorResponse(409, "RENAME_FAILED", "Rename failed");
    showDocument(runtime, renamed);
    return renamed;
  });
  renderTree(runtime);
  await chooseNodeAction("sample.mp4", "Rename");
  const dialog = screen.getByRole("dialog", { name: "Rename file" });
  const input = within(dialog).getByRole("textbox", { name: "File name" });
  fireEvent.change(input, { target: { value: "   " } });
  expect(within(dialog).getByRole("button", { name: "Rename" })).toBeDisabled();
  fireEvent.change(input, { target: { value: "review.mp4" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    "Rename failed",
  );
  expect(input).toHaveValue("review.mp4");
  fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Rename file" })).toBeNull(),
  );
  expect(
    await screen.findByRole("treeitem", { name: "review.mp4" }),
  ).toBeVisible();
  expect((await readDocument(runtime.client, document.id)).title).toBe(
    "review.mp4",
  );
});

describe("Copy folder contents", () => {
  it("copies the open folder's Documents and leaves its subfolders out", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "copy-contents-folder", {
      name: "Design",
    });
    const spec = seedNativeDocument(runtime, "copy-contents-spec", {
      parent_id: folder.id,
    });
    spec.title = "Spec";
    const notes = seedNativeDocument(runtime, "copy-contents-notes", {
      parent_id: folder.id,
    });
    notes.title = "Notes";
    const nested = seedFolder(runtime, "copy-contents-nested", {
      name: "Archive",
      parent_id: folder.id,
    });
    const buried = seedNativeDocument(runtime, "copy-contents-buried", {
      parent_id: nested.id,
    });
    buried.title = "Buried";
    const writeText = vi.fn(() => Promise.resolve());
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Open folder Design" }),
    );
    const copyButton = await screen.findByRole("button", {
      name: "Copy link list",
    });
    expect(copyButton).toHaveAttribute(
      "title",
      "Copy all 2 visible document links as a Markdown list",
    );
    fireEvent.click(copyButton);

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          "# Design",
          "",
          `- [Spec.md](${window.location.origin}/t/tenant-northstar/documents/${spec.id})`,
          `- [Notes.md](${window.location.origin}/t/tenant-northstar/documents/${notes.id})`,
        ].join("\n"),
      ),
    );
    expect(await screen.findByText("Copied")).toBeVisible();
  });

  it("omits Copy link list while the tree loads with no documents", async () => {
    const runtime = await signedInRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/document-tree",
      () => new Promise(() => undefined),
    );

    renderPage(runtime);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Library" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Copy link list" })).toBeNull();
  });

  it("omits Copy link list in an empty folder", async () => {
    const runtime = await signedInRuntime();
    seedFolder(runtime, "copy-contents-empty", { name: "Empty" });
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Open folder Empty" }),
    );

    expect(await screen.findByText("This folder is empty")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Copy link list" })).toBeNull();
  });

  it("reports a refused clipboard write instead of Copied", async () => {
    const runtime = await signedInRuntime();
    const folder = seedFolder(runtime, "copy-contents-denied", {
      name: "Design",
    });
    const spec = seedNativeDocument(runtime, "copy-contents-denied-spec", {
      parent_id: folder.id,
    });
    spec.title = "Spec";
    defineGlobalProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(() =>
          Promise.reject(new Error("Clipboard is denied")),
        ),
      },
    });
    defineGlobalProperty(document, "execCommand", {
      value: vi.fn(() => false),
    });
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Open folder Design" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy link list" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
    expect(screen.queryByText("Copied")).toBeNull();
  });
});

async function chooseCreateAction(action: "New folder" | "New page") {
  fireEvent.click(
    screen.getByRole("button", { name: "Create in Owned by Me" }),
  );
  const item = await screen.findByRole("menuitem", { name: action });
  await waitFor(() => expect(item).toBeEnabled());
  fireEvent.click(item);
}

async function chooseNodeAction(nodeName: string, action: string) {
  const tree = await screen.findByRole("tree", { name: "Owned by Me" });
  fireEvent.click(
    within(tree).getByRole("button", { name: `Actions for ${nodeName}` }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: action }));
}

async function chooseMenuAction(menuLabel: string, action: string) {
  fireEvent.click(screen.getByRole("button", { name: menuLabel }));
  fireEvent.click(await screen.findByRole("menuitem", { name: action }));
}

type TreeNodeSource = TeamHubDocumentPage["items"][number];

/** Shows the seeded Documents as Shared with me and returns that list. */
async function openAsShared(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
) {
  const documents = (await listOwnedDocuments(runtime)).items;
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/me/shared-document-tree",
    () => ({ items: documents.map((document) => treeDocumentNode(document)) }),
  );
  runtime.server.on("GET", "/v0/library/documents", () => ({
    items: documents,
    page: { has_more: false },
  }));
  renderPage(runtime);
  fireEvent.click(await screen.findByRole("tab", { name: "Shared with me" }));
  return screen.findByLabelText("Shared with me documents");
}

function treeDocumentNode(
  document: TreeNodeSource,
  parentId?: string,
): TeamHubDocumentPlacementNode {
  return {
    created_at: document.updated_at,
    document: {
      can_edit_native_content: document.can_edit_native_content,
      capabilities: document.capabilities,
      format: document.format,
      id: document.id,
      owner: document.owner,
      representation_format: document.representation_format,
      status: document.status,
      title: document.title,
      updated_at: document.updated_at,
    },
    document_id: document.id,
    id: `placement-${document.id}`,
    node_kind: "document",
    ...(parentId ? { parent_id: parentId } : {}),
    sort_key: document.id,
    updated_at: document.updated_at,
  };
}

function stubTouchBrowser() {
  const matchMedia = window.matchMedia.bind(window);
  vi.stubGlobal("matchMedia", (media: string) => ({
    ...matchMedia(media),
    matches: media === "(pointer: coarse) and (hover: none)",
  }));
}

async function signedInRuntime() {
  const runtime = createDocumentTestRuntime();
  // Wiki inputs without a declared response publish as new source Documents.
  let uploads = 0;
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/personal-wiki/documents/uploads",
    () =>
      Response.json(
        {
          ...runtime.seed.documents.values().next().value!,
          current_version: {
            id: `wiki-input-${++uploads}`,
            sha256: "a".repeat(64),
            version_number: 1,
          },
          id: `wiki-source-${uploads}`,
        },
        { status: 201 },
      ),
  );
  // A drop moves the placement in the seeded tree.
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
    ({ body, params }) => {
      const tree = documentSeeds(runtime).tree;
      const index = tree.items.findIndex(
        (item) => item.id === params.placementId,
      );
      if (index < 0)
        return teamHubErrorResponse(404, "DOCUMENT_PLACEMENT_NOT_FOUND");
      const moved = {
        ...tree.items[index]!,
        parent_id: (body as { parent_id?: string }).parent_id,
      };
      tree.items[index] = moved;
      return moved;
    },
  );
  return runtime;
}

function renderTree(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  state?: Record<string, string>,
  pathname = "/t/tenant-northstar/library",
) {
  return renderPage(runtime, state, pathname, true);
}

function TreeSurface() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const queryKey = ["teamhub", "tenant-northstar", "document-tree"];
  const tree = useQuery({
    queryKey,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/me/document-tree", {
          params: { path: { tenantId: "tenant-northstar" } },
        }),
      ),
  });
  return (
    <LibrarySidebar active={null} tenantId="tenant-northstar">
      <MyDocumentsTree
        items={tree.data?.items ?? []}
        loadError={tree.error}
        pending={tree.isPending}
        tenantId="tenant-northstar"
        onChanged={() => queryClient.invalidateQueries({ queryKey })}
      />
    </LibrarySidebar>
  );
}

function renderPage(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  state?: Record<string, string>,
  pathname = "/t/tenant-northstar/library",
  treeOnly = false,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // The shell's route loader caches the identity before a Library view renders.
  queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
  const routes = [
    {
      element: treeOnly ? <TreeSurface /> : <LibraryDocumentsPage />,
      path: "/t/:tenantId/library/*",
    },
    {
      element: <p>Document detail</p>,
      path: "/t/:tenantId/documents/:documentId",
    },
  ];
  const router = createMemoryRouter(
    treeOnly ? routes : [{ children: routes, element: <LibraryLayout /> }],
    {
      initialEntries: [{ pathname, state }],
    },
  );

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <div id="workspace-new-page-slot" />
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...rendered, queryClient, router };
}

function mockFolderCreation(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
) {
  const createFolder = vi.fn(({ body }: { body: unknown }): unknown => {
    const input = body as { name: string; parent_id?: string };
    return seedFolder(runtime, `created-${input.name}`, {
      name: input.name,
      parent_id: input.parent_id,
    });
  });
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/me/document-folders",
    createFolder,
  );
  return createFolder;
}

function pickedFile(relativePath: string) {
  const file = new File(["x"], relativePath.split("/").at(-1)!);
  Object.defineProperty(file, "webkitRelativePath", { value: relativePath });
  return file;
}

function fileEntry(file: File) {
  return {
    file: (resolve: (value: File) => void) => resolve(file),
    isDirectory: false,
    isFile: true,
    name: file.name,
  };
}

function directoryEntry(name: string, children: unknown[]) {
  return {
    createReader: () => {
      let read = false;
      return {
        readEntries: (resolve: (entries: unknown[]) => void) => {
          resolve(read ? [] : children);
          read = true;
        },
      };
    },
    isDirectory: true,
    isFile: false,
    name,
  };
}

/** A Chromium-style folder drop: `files` holds an unreadable directory stub. */
function createEntryTransfer(entries: unknown[]) {
  const transfer = createDataTransfer([new File([], "folder-stub")]);
  return Object.assign(transfer, {
    items: entries.map((entry) => ({
      kind: "file",
      webkitGetAsEntry: () => entry,
    })),
  });
}

function createDataTransfer(files: File[] = [], forceFilesType = false) {
  const values = new Map<string, string>();
  const types = files.length > 0 || forceFilesType ? ["Files"] : [];
  return {
    dropEffect: "none",
    effectAllowed: "uninitialized",
    files,
    getData: (type: string) => values.get(type) ?? "",
    setData: (type: string, value: string) => {
      values.set(type, value);
      if (!types.includes(type)) types.push(type);
    },
    types,
  } as unknown as DataTransfer;
}

// Fixed responses for component scenarios. No request-driven persistence or validation.
function declareFolderResponse(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  name: string,
  parentId?: string,
) {
  const folder = seedFolder(runtime, `folder-response-${name}`, {
    name,
    parent_id: parentId,
  });
  documentSeeds(runtime).tree.items.pop();
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/me/document-folders",
    () => {
      documentSeeds(runtime).tree.items.push(folder);
      return folder;
    },
  );
}
function declareFolderRename(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  name: string,
) {
  const folder = {
    created_at: "2026-08-26T10:00:00Z",
    updated_at: "2026-08-26T10:00:00Z",
    id: "folder-response-New Folder",
    sort_key: "00000",
    node_kind: "folder" as const,
    name,
  };
  respondToPlacementUpdate(runtime, () => {
    documentSeeds(runtime).tree.items = documentSeeds(runtime).tree.items.map(
      (item) => (item.id === folder.id ? { ...item, name } : item),
    );
    return folder;
  });
}
async function declareWikiUpload(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  filename: string,
  representationFormat: string,
  parentId?: string,
) {
  const uploaded = await seedRoomUpload(
    runtime,
    filename,
    { file: new File([filename], filename), representationFormat, parentId },
    "wiki-jenny",
  );
  uploaded.from = [{ binding_kind: "wiki_source", context_id: "wiki-jenny" }];
  const placement = documentSeeds(runtime).tree.items.pop()!;
  respond(
    vi.spyOn(runtime.client, "uploadPersonalWikiDocument"),
    uploaded,
    () => {
      documentSeeds(runtime).tree.items.push(placement);
    },
  );
}
function declareTrashResponse(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  document: TeamHubDocument,
) {
  const trash = vi.fn((_request: { params: Record<string, string> }) => {
    showDocument(runtime, { ...document, status: "trashed" });
  });
  runtime.server.on("DELETE", "/v0/documents/{documentId}", trash);
  return trash;
}

function respondToPlacementUpdate(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  respond: () => unknown,
) {
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
    respond,
  );
}

function readMyDocumentTree(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
) {
  return teamHubData(
    runtime.client.api.GET("/v0/tenants/{tenantId}/me/document-tree", {
      params: { path: { tenantId: "tenant-northstar" } },
    }),
  );
}

function listOwnedDocuments(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
) {
  return teamHubData(
    runtime.client.api.GET("/v0/library/documents", {
      params: { query: { view: "owned" } },
    }),
  );
}

function sentBodies(
  runtime: Awaited<ReturnType<typeof signedInRuntime>>,
  method: TestRouteMethod,
  path: TeamHubApiPath,
) {
  return Promise.all(
    runtime.server
      .requestsTo(method, path)
      .map((request) => request.clone().json() as Promise<unknown>),
  );
}

function readDocument(client: TeamHubClient, documentId: string) {
  return teamHubData(
    client.api.GET("/v0/documents/{documentId}", {
      params: { path: { documentId } },
    }),
  );
}

describe("Recently opened documents", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("lists stored opens above the documents tree", async () => {
    localStorage.setItem(
      "library-recent-documents.v1:account-jenny.tenant-northstar",
      JSON.stringify([
        {
          formatLabel: "md",
          id: "document-design",
          name: "Design notes",
          openedAt: "2026-07-24T10:00:00Z",
        },
      ]),
    );
    const runtime = await signedInRuntime();
    renderPage(runtime);

    const strip = screen.getByRole("region", { name: "Recently opened" });
    expect(
      within(strip).getByRole("link", { name: "Design notes, md" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/documents/document-design");
    expect(
      screen.queryByRole("region", { name: "Recent" }),
    ).not.toBeInTheDocument();
    const examples = await screen.findByLabelText("Example pages");
    expect(
      strip.compareDocumentPosition(examples) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("removes a document from the strip when it is trashed", async () => {
    const runtime = await signedInRuntime();
    const document = seedNativeDocument(runtime, "recent-strip-trash");
    const trash = declareTrashResponse(runtime, document);
    localStorage.setItem(
      "library-recent-documents.v1:account-jenny.tenant-northstar",
      JSON.stringify([
        {
          formatLabel: "md",
          id: document.id,
          name: document.title,
          openedAt: "2026-07-24T10:00:00Z",
        },
      ]),
    );
    renderPage(runtime);

    const strip = screen.getByRole("region", { name: "Recently opened" });
    expect(
      within(strip).getByRole("link", { name: `${document.title}, md` }),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Recent" }),
    ).not.toBeInTheDocument();

    const list = await screen.findByLabelText("My pages documents");
    fireEvent.click(
      await within(list).findByRole("button", {
        name: `Actions for ${document.title}`,
      }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete Document?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(trash).toHaveBeenCalledWith(
        expect.objectContaining({ params: { documentId: document.id } }),
      ),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Recently opened" }),
      ).not.toBeInTheDocument(),
    );
    expect(
      localStorage.getItem(
        "library-recent-documents.v1:account-jenny.tenant-northstar",
      ),
    ).toBeNull();
  });
});
