import {
  useQuery,
  useQueryClient,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  createDocumentTestRuntime,
  seedFolder,
  seedNativeDocument,
  documentSeeds,
} from "@/test/document-scenarios";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  useTeamHubRuntime,
  TeamHubRuntimeProvider,
} from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";

import { LibraryLayout } from "./library-layout";
import { libraryMessages as m } from "./library.messages";
import { LibrarySidebar } from "./library-sidebar";
import {
  LibraryDocumentsPage,
  MyDocumentsTree,
} from "./library-documents-page";

describe("Library Home", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("offers My pages, Shared with me, Meetings, and Gallery without Favorite or Unfiled", async () => {
    const runtime = createDocumentTestRuntime();

    renderHome(runtime);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Library" }),
    ).toBeVisible();
    const tabs = within(
      screen.getByRole("tablist", { name: "Library views" }),
    ).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "My pages",
      "Shared with me",
      "Meetings",
      "Gallery",
    ]);
    expect(screen.getByRole("tab", { name: "My pages" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByRole("tab", { name: "Recent" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Favorites" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Unfiled" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Documents" })).toBeNull();
  });

  it("shows the persistent Library sidebar on the Workspace home and keeps the tab in the URL", async () => {
    const runtime = createDocumentTestRuntime();
    // A page of one's own, so My pages lists it with its filters.
    seedNativeDocument(runtime, "own-page");

    const { router } = renderHome(runtime);
    expect(
      await screen.findByRole("tab", { name: "My pages" }),
    ).toHaveAttribute("aria-selected", "true");
    const sidebar = screen.getByRole("complementary", {
      name: "Library sidebar",
    });
    expect(sidebar).toBeVisible();
    const tablist = screen.getByRole("tablist", { name: "Library views" });
    expect(tablist).toHaveClass("sm:hidden");
    expect(within(sidebar).queryByText("Files")).toBeNull();
    expect(within(sidebar).getAllByText("My pages")).toHaveLength(1);
    expect(within(sidebar).getAllByText("Shared with me")).toHaveLength(1);
    expect(within(sidebar).getAllByText("Meetings")).toHaveLength(1);
    expect(
      within(sidebar).getByRole("link", { name: "My pages" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      screen.getByRole("separator", { name: "Resize Library sidebar" }),
    ).toBeVisible();
    expect(
      within(sidebar).getByRole("region", { name: "Owned by Me tree" }),
    ).toBeVisible();
    // Clicking the left chevron toggles the subtree without switching views.
    const ownedToggle = within(sidebar).getByRole("button", {
      name: "Expand Owned by Me",
    });
    fireEvent.click(ownedToggle);
    expect(
      within(sidebar).getByRole("button", { name: "Collapse Owned by Me" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(router.state.location.search).toBe("");
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Collapse Owned by Me" }),
    );
    expect(
      screen.queryByRole("button", { name: "Search documents" }),
    ).not.toBeInTheDocument();
    expect(
      await screen.findByRole("combobox", { name: "Sort documents" }),
    ).toBeVisible();
    // Sorting is the list's one control; there is no type filter.
    expect(screen.queryByRole("combobox", { name: "File type" })).toBeNull();

    // Collapsing the desktop sidebar reveals the inline workspace tabs.
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Hide Library sidebar" }),
    );
    expect(tablist).not.toHaveClass("sm:hidden");
    fireEvent.click(
      screen.getByRole("button", { name: "Show Library sidebar" }),
    );
    expect(tablist).toHaveClass("sm:hidden");

    const restoredSidebar = screen.getByRole("complementary", {
      name: "Library sidebar",
    });
    fireEvent.click(
      within(restoredSidebar).getByRole("link", { name: "Shared with me" }),
    );
    expect(router.state.location.search).toBe("?tab=shared");
    expect(
      within(restoredSidebar).getByRole("link", { name: "Shared with me" }),
    ).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("tab", { name: "Shared with me" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    fireEvent.click(
      within(restoredSidebar).getByRole("link", { name: "Meetings" }),
    );
    expect(router.state.location.search).toBe("?tab=meetings");
    expect(
      within(restoredSidebar).getByRole("link", { name: "Meetings" }),
    ).toHaveAttribute("aria-current", "page");
    // No meetings yet, so the intro stands in for the ranges.
    expect(
      await screen.findByRole("heading", { name: "Record your first meeting" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("combobox", { name: "Sort documents" }),
    ).toBeNull();

    fireEvent.click(
      within(restoredSidebar).getByRole("link", { name: "My pages" }),
    );
    expect(router.state.location.search).toBe("");
    expect(
      within(restoredSidebar).getByRole("link", { name: "My pages" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("lists canonical recently opened Documents as page sketches", async () => {
    const runtime = createDocumentTestRuntime();

    renderHome(runtime);

    const recent = await screen.findByRole("region", { name: "Recent" });
    expect(
      await within(recent).findByRole("link", { name: "product-v0-brief.md" }),
    ).toBeVisible();
    // A card is only its sketch: no owner, source or time under it.
    expect(within(recent).queryByText("Visible in Room")).toBeNull();
    expect(within(recent).queryByText("Visible in room")).toBeNull();
    expect(within(recent).queryByText("Jenny Bin")).toBeNull();
    expect(recent.querySelector("time")).toBeNull();
    // A card only opens its page: no download or actions buttons on it.
    expect(
      within(recent).queryByRole("button", { name: /^Download / }),
    ).toBeNull();
    expect(
      within(recent).queryByRole("button", { name: /^Actions for / }),
    ).toBeNull();
    expect(screen.queryByText(/blocknote/i)).not.toBeInTheDocument();
  });

  it("opens a recent file through its document route", async () => {
    const runtime = createDocumentTestRuntime();

    const { router } = renderHome(runtime);

    const recent = await screen.findByRole("region", { name: "Recent" });
    fireEvent.click(
      await within(recent).findByRole("link", { name: "product-v0-brief.md" }),
    );

    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/documents/document-product-v0-brief",
    );
  });

  it("restores the My Documents sidebar scroll position after route remount", async () => {
    const runtime = createDocumentTestRuntime();

    const first = renderHome(runtime, true);
    const sidebar = await screen.findByRole("complementary", {
      name: "Library sidebar",
    });
    sidebar.scrollTop = 180;
    fireEvent.scroll(sidebar);
    first.unmount();

    renderHome(runtime, true);

    expect(
      screen.getByRole("complementary", { name: "Library sidebar" }),
    ).toHaveProperty("scrollTop", 180);
  });

  it("creates an empty My Documents folder from the sidebar tree without an Artifact room", async () => {
    const runtime = createDocumentTestRuntime();

    const folder = seedFolder(runtime, "folder-new", { name: "New Folder" });
    documentSeeds(runtime).tree.items = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/document-folders",
      () => {
        documentSeeds(runtime).tree.items = [folder];
        return folder;
      },
    );
    renderHome(runtime, true);

    await chooseCreateAction("New folder");
    expect(
      await screen.findByRole("textbox", { name: "Rename folder" }),
    ).toHaveFocus();

    await vi.waitFor(async () => {
      await expect(
        teamHubData(
          runtime.client.api.GET("/v0/tenants/{tenantId}/me/document-tree", {
            params: { path: { tenantId: "tenant-northstar" } },
          }),
        ),
      ).resolves.toEqual({
        items: expect.arrayContaining([
          expect.objectContaining({ name: "New Folder", node_kind: "folder" }),
        ]),
      });
    });
  });

  it("creates a new document in user-files from the header New menu and opens it", async () => {
    const runtime = createDocumentTestRuntime();

    const document = seedNativeDocument(runtime, "new-page");
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/documents",
      () => document,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}",
      () => document,
    );
    const { router } = renderHome(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Create in My pages" }),
    );
    const newFile = await screen.findByRole("menuitem", {
      name: translate(m.newFile),
    });
    await waitFor(() => expect(newFile).toBeEnabled());
    fireEvent.click(newFile);

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toMatch(
        /^\/t\/tenant-northstar\/documents\/document-/,
      );
    });
    expect(router.state.location.pathname).not.toContain("undefined");
  });

  it("places This day and What changed this week in a secondary nav pill bar outside Recent", async () => {
    const runtime = createDocumentTestRuntime();
    renderHome(runtime);

    const timeNav = await screen.findByRole("navigation", {
      name: "Library time views",
    });
    expect(
      within(timeNav).getByRole("link", { name: "This day" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library/day");
    expect(
      within(timeNav).getByRole("link", { name: "What changed this week" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library/changed");

    const recent = screen.getByRole("region", { name: "Recent" });
    expect(
      within(recent).queryByRole("link", { name: "What changed this week" }),
    ).toBeNull();
  });

  it("shows one coherent recent surface by hiding Recent cards while Recently opened has entries, and restores Recent on Clear", async () => {
    const runtime = createDocumentTestRuntime();
    window.localStorage.setItem(
      "library-recent-documents.v1:account-jenny.tenant-northstar",
      JSON.stringify([
        {
          formatLabel: "md",
          id: "document-product-v0-brief",
          name: "product-v0-brief",
          openedAt: "2026-07-24T10:00:00Z",
        },
      ]),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      teamHubIdentityQueryKey,
      await teamHubData(runtime.client.api.GET("/v0/me")),
    );
    const router = createMemoryRouter(
      [
        {
          children: [{ element: <LibraryDocumentsPage />, index: true }],
          element: <LibraryLayout />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library"] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={<p>Loading Home</p>}>
            <div id="workspace-new-page-slot" />
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const strip = await screen.findByRole("region", {
      name: "Recently opened",
    });
    expect(strip).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Recent" }),
    ).not.toBeInTheDocument();

    fireEvent.click(within(strip).getByRole("button", { name: "Clear" }));

    expect(
      screen.queryByRole("region", { name: "Recently opened" }),
    ).not.toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Recent" })).toBeVisible();
  });

  it("filters visible folders and documents with inline search, Escape, Clear, and filtered empty state", async () => {
    const runtime = createDocumentTestRuntime();
    const design = seedFolder(runtime, "folder-design", { name: "Design" });
    const spec = seedNativeDocument(runtime, "spec-guide", {
      parent_id: design.id,
    });
    spec.title = "spec-guide";
    const notes = seedNativeDocument(runtime, "daily-notes");
    notes.title = "daily-notes";

    renderHome(runtime);

    const search = await screen.findByRole("searchbox", {
      name: "Search documents and folders",
    });
    expect(search).toHaveAttribute(
      "placeholder",
      "Search documents and folders...",
    );
    expect(
      await screen.findByRole("button", { name: "Open folder Design" }),
    ).toBeVisible();

    // Matches folder and nested document inside the My pages list.
    fireEvent.change(search, { target: { value: "spec" } });
    const list = screen.getByLabelText("My pages documents");
    expect(
      within(list).getByRole("link", { name: "spec-guide.md" }),
    ).toBeVisible();
    expect(
      within(list).queryByRole("link", { name: "daily-notes.md" }),
    ).toBeNull();

    // Filtered empty state offers Clear filters.
    fireEvent.change(search, { target: { value: "no-such-file" } });
    expect(screen.getByText(translate(m.noMatchingDocuments))).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.clearFilters) }),
    );
    expect(search).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Open folder Design" }),
    ).toBeVisible();

    // Escape clears search.
    fireEvent.change(search, { target: { value: "Design" } });
    const filteredList = screen.getByLabelText("My pages documents");
    expect(
      within(filteredList).getByRole("button", { name: "Open folder Design" }),
    ).toBeVisible();
    expect(
      within(filteredList).queryByRole("link", { name: "daily-notes.md" }),
    ).toBeNull();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(
      within(screen.getByLabelText("My pages documents")).getByRole("link", {
        name: "daily-notes.md",
      }),
    ).toBeVisible();

    // Inline Clear button clears search.
    fireEvent.change(search, { target: { value: "daily" } });
    const clear = screen.getByRole("button", {
      name: translate(m.clearSearch),
    });
    expect(clear).toHaveClass(
      "size-8",
      "focus-visible:ring-2",
      "focus-visible:ring-app-focus",
    );
    fireEvent.click(clear);
    expect(search).toHaveValue("");
  });

  it("offers onboarding guides and add-first-page guidance in a genuine empty My pages state", async () => {
    const runtime = createDocumentTestRuntime();
    documentSeeds(runtime).tree.items = [];

    renderHome(runtime);

    expect(await screen.findByText("Add your first page")).toBeVisible();
    const examples = screen.getByLabelText("Example pages");
    expect(
      within(examples).getByRole("link", {
        name: /Getting started with LingerX/,
      }),
    ).toBeVisible();
    expect(
      within(examples).getByRole("link", { name: /How your Wiki learns/ }),
    ).toBeVisible();
  });

  it("renames, moves, and deletes folders directly from Library home via folder ActionMenu", async () => {
    const runtime = createDocumentTestRuntime();
    const alpha = seedFolder(runtime, "folder-alpha", { name: "Alpha" });
    const archive = seedFolder(runtime, "folder-archive", { name: "Archive" });
    documentSeeds(runtime).tree.items = [alpha, archive];

    const patchCalls: Array<{ body: unknown; placementId: string }> = [];
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      ({ body, params }) => {
        patchCalls.push({ body, placementId: params.placementId ?? "" });
        const payload = body as { name?: string; parent_id?: string };
        documentSeeds(runtime).tree.items = documentSeeds(
          runtime,
        ).tree.items.map((item) =>
          item.id === params.placementId && item.node_kind === "folder"
            ? {
                ...item,
                ...(payload.name ? { name: payload.name } : {}),
                ...(payload.parent_id ? { parent_id: payload.parent_id } : {}),
              }
            : item,
        );
        return documentSeeds(runtime).tree.items.find(
          (item) => item.id === params.placementId,
        );
      },
    );
    const deleteCalls: string[] = [];
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      ({ params }) => {
        deleteCalls.push(params.placementId ?? "");
        documentSeeds(runtime).tree.items = documentSeeds(
          runtime,
        ).tree.items.filter((item) => item.id !== params.placementId);
      },
    );

    renderHome(runtime);

    // Rename Alpha -> Alpha Renamed
    fireEvent.click(
      await screen.findByRole("button", { name: "Actions for Alpha" }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const renameDialog = await screen.findByRole("dialog", {
      name: "Rename folder",
    });
    fireEvent.change(
      within(renameDialog).getByRole("textbox", { name: "Folder name" }),
      { target: { value: "Alpha Renamed" } },
    );
    fireEvent.click(within(renameDialog).getByRole("button", { name: "Save" }));
    expect(
      await screen.findByRole("button", { name: "Open folder Alpha Renamed" }),
    ).toBeVisible();
    expect(patchCalls[0]).toEqual({
      body: { name: "Alpha Renamed" },
      placementId: "folder-alpha",
    });

    // Move Alpha Renamed -> Archive
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Alpha Renamed" }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move" }));
    const moveDialog = await screen.findByRole("dialog", {
      name: "Move Alpha Renamed to…",
    });
    fireEvent.click(
      within(moveDialog).getByRole("button", { name: "Select Archive" }),
    );
    fireEvent.click(
      within(moveDialog).getByRole("button", { name: "Move here" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Open folder Alpha Renamed" }),
      ).toBeNull(),
    );
    expect(patchCalls[1]).toEqual({
      body: { parent_id: "folder-archive" },
      placementId: "folder-alpha",
    });

    // Delete Archive with confirmation dialog
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Archive" }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete folder",
    });
    const confirmDeleteBtn = within(deleteDialog).getByRole("button", {
      name: "Delete folder",
    });
    await waitFor(() => expect(confirmDeleteBtn).not.toBeDisabled());
    fireEvent.click(confirmDeleteBtn);
    await waitFor(() => expect(deleteCalls).toEqual(["folder-archive"]));
  });

  it("switches back to My pages when creating a folder from Shared with me or Meetings", async () => {
    const runtime = createDocumentTestRuntime();
    documentSeeds(runtime).tree.items = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/document-folders",
      ({ body }) => {
        const name = (body as { name: string }).name;
        const created = seedFolder(runtime, "folder-created", { name });
        documentSeeds(runtime).tree.items = [created];
        return created;
      },
    );

    const { router } = renderHome(runtime);
    fireEvent.click(await screen.findByRole("tab", { name: "Shared with me" }));
    expect(router.state.location.search).toBe("?tab=shared");

    fireEvent.click(screen.getByRole("button", { name: "Create in My pages" }));
    const newFolder = await screen.findByRole("menuitem", {
      name: "New folder",
    });
    await waitFor(() => expect(newFolder).toBeEnabled());
    fireEvent.click(newFolder);

    const dialog = await screen.findByRole("dialog", { name: "New folder" });
    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "Folder name" }),
      { target: { value: "Quarterly" } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(router.state.location.search).toBe(""));
    expect(
      await screen.findByRole("button", { name: "Open folder Quarterly" }),
    ).toBeVisible();
  });
});

async function chooseCreateAction(action: "New folder") {
  fireEvent.click(
    await screen.findByRole("button", { name: "Create in Owned by Me" }),
  );
  const item = await screen.findByRole("menuitem", { name: action });
  await waitFor(() => expect(item).toBeEnabled());
  fireEvent.click(item);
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
    <LibrarySidebar active="overview" tenantId="tenant-northstar">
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

function renderHome(
  runtime: ReturnType<typeof createDocumentTestRuntime>,
  treeOnly = false,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        children: [
          {
            element: treeOnly ? <TreeSurface /> : <LibraryDocumentsPage />,
            index: true,
          },
        ],
        ...(treeOnly ? {} : { element: <LibraryLayout /> }),
        path: "/t/:tenantId/library",
      },
      {
        element: <p>Document surface</p>,
        path: "/t/:tenantId/documents/:documentId",
      },
    ],
    { initialEntries: ["/t/tenant-northstar/library"] },
  );

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <Suspense fallback={<p>Loading Home</p>}>
          <div id="workspace-new-page-slot" />
          <RouterProvider router={router} />
        </Suspense>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { ...rendered, queryClient, router };
}

function createTestStorage(): Storage {
  const values = new Map<string, string>();
  return {
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}
