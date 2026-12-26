import { BlockNoteEditor } from "@blocknote/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, it, vi } from "vitest";
import { WorkspaceTreeContext } from "@/features/library/workspace-tree";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { translate } from "@/i18n/language";
import { WikiPreviewPage } from "./wiki-preview-page";
import { wikiMessages as m } from "./wiki.messages";
import { readRecentWikiPages } from "./recent-wiki-pages";
import {
  serveWikiDocuments,
  serveWikiStatus,
  wikiDocument,
} from "./wiki.test-support";

it("opens a page being written in the published page layout", async () => {
  const runtime = createTestTeamHubRuntime();
  const contactOut = wikiDocument("client-one", "ContactOut.md", "wiki_page");
  contactOut.from[0]!.page_key = "clients/contactout.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [contactOut],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    id: "wiki-tenant-northstar",
    latest_refresh_id: "refresh-1",
    owner_actor_id: "actor-human",
    preview_revision: 1,
    published_generation: 1,
    state: "refreshing",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/preview",
    () => ({
      "projects/lev8.md": `---\n${JSON.stringify({ type: "Project", title: "Lev8" })}\n---\n\n# Lev8\n\nVisitor identity.\n\n[ContactOut](../clients/contactout.md)\n`,
    }),
  );
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/wiki-preview", element: <WikiPreviewPage /> }],
    {
      initialEntries: [
        "/t/tenant-northstar/wiki-preview?page=projects%2Flev8.md",
      ],
    },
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
  expect(
    await screen.findByRole("heading", { level: 1, name: "Lev8" }),
  ).toBeVisible();
  expect(screen.queryByText("Lev8.md")).toBeNull();
  expect(screen.getAllByText("Lev8").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("Generating")).toHaveAttribute(
    "title",
    "Not published yet. This page may still change.",
  );
  expect(
    await screen.findByText(/Visitor identity\./, {}, { timeout: 15_000 }),
  ).toBeVisible();
  expect(screen.getByRole("link", { name: "ContactOut" })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/documents/client-one",
  );
}, 20_000);

it("records the previewed page for the Wiki home", async () => {
  localStorage.clear();
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    id: "wiki-tenant-northstar",
    latest_refresh_id: "refresh-1",
    owner_actor_id: "actor-human",
    preview_revision: 1,
    published_generation: 1,
    state: "refreshing",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/preview",
    () => ({
      "projects/lev8.md": `---\n${JSON.stringify({ type: "Project", title: "Lev8" })}\n---\n\n# Lev8\n`,
    }),
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/wiki-preview", element: <WikiPreviewPage /> }],
    {
      initialEntries: [
        "/t/tenant-northstar/wiki-preview?page=projects%2Flev8.md",
      ],
    },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  expect(
    await screen.findByRole("heading", { level: 1, name: "Lev8" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(readRecentWikiPages("account-jenny", "tenant-northstar")).toEqual([
      {
        id: "projects/lev8",
        name: "Lev8",
        openedAt: expect.any(String),
        path: "/t/tenant-northstar/wiki-preview?page=projects%2Flev8.md",
      },
    ]),
  );
});

it("offers the mobile drawer toggle and Back to Wiki link on both loaded and missing previews", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    id: "wiki-tenant-northstar",
    latest_refresh_id: "refresh-1",
    owner_actor_id: "actor-human",
    preview_revision: 1,
    published_generation: 1,
    state: "idle",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/preview",
    () => ({}),
  );
  const setOpen = vi.fn();
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/wiki-preview", element: <WikiPreviewPage /> }],
    {
      initialEntries: [
        "/t/tenant-northstar/wiki-preview?page=projects%2Fmissing.md",
      ],
    },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <WorkspaceTreeContext value={{ open: false, setOpen }}>
          <RouterProvider router={router} />
        </WorkspaceTreeContext>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("This page was not published.")).toBeVisible();
  const backLinks = screen.getAllByRole("link", { name: "Back to Wiki" });
  expect(backLinks.length).toBeGreaterThan(0);
  for (const link of backLinks) {
    expect(link).toHaveAttribute("href", "/t/tenant-northstar/library/wiki");
  }
  fireEvent.click(
    screen.getByRole("button", { name: translate(m.openLibraryPages) }),
  );
  expect(setOpen).toHaveBeenCalledWith(true);
});

it("keeps the read-only BlockNote editor mounted across unchanged 2s refresh polls", async () => {
  const createEditorSpy = vi.spyOn(BlockNoteEditor, "create");
  try {
    const runtime = createTestTeamHubRuntime();
    const contactOut = wikiDocument("client-one", "ContactOut.md", "wiki_page");
    contactOut.from[0]!.page_key = "clients/contactout.md";
    serveWikiDocuments(runtime).mockResolvedValue({
      items: [contactOut],
      page: { has_more: false },
    });
    serveWikiStatus(runtime).mockResolvedValue({
      created_at: "2026-08-23T00:00:00.000Z",
      id: "wiki-tenant-northstar",
      latest_refresh_id: "refresh-1",
      owner_actor_id: "actor-human",
      preview_revision: 1,
      published_generation: 1,
      state: "refreshing",
      tenant_id: "tenant-northstar",
      updated_at: "2026-08-23T00:00:00.000Z",
    });
    let previewRequests = 0;
    const markdown = `---\n${JSON.stringify({ type: "Project", title: "Lev8" })}\n---\n\n# Lev8\n\nVisitor identity.\n\n[ContactOut](../clients/contactout.md)\n`;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/preview",
      () => {
        previewRequests += 1;
        return {
          "projects/lev8.md": markdown,
        };
      },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [{ path: "/t/:tenantId/wiki-preview", element: <WikiPreviewPage /> }],
      {
        initialEntries: [
          "/t/tenant-northstar/wiki-preview?page=projects%2Flev8.md",
        ],
      },
    );
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/Visitor identity\./)).toBeVisible();
    const initialEditorElement = container.querySelector(".bn-editor");
    expect(initialEditorElement).not.toBeNull();
    const initialCreateCount = createEditorSpy.mock.calls.length;
    expect(initialCreateCount).toBeGreaterThan(0);

    // Simulate 3 consecutive 2s refresh poll cycles returning fresh responses
    // with identical markdown and page keys.
    for (let tick = 0; tick < 3; tick += 1) {
      await act(async () => {
        await queryClient.refetchQueries({
          queryKey: ["teamhub", "tenant-northstar", "personal-wiki-preview"],
        });
      });
    }

    expect(previewRequests).toBeGreaterThanOrEqual(4);
    expect(createEditorSpy).toHaveBeenCalledTimes(initialCreateCount);
    expect(container.querySelector(".bn-editor")).toBe(initialEditorElement);
  } finally {
    createEditorSpy.mockRestore();
  }
});

it("passes pageResource to preview documents and preserves #L line hashes on cross-preview provenance links", async () => {
  localStorage.clear();
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-12-09T00:00:00.000Z",
    id: "wiki-tenant-northstar",
    latest_refresh_id: "refresh-1",
    owner_actor_id: "actor-human",
    preview_revision: 1,
    published_generation: 1,
    state: "refreshing",
    tenant_id: "tenant-northstar",
    updated_at: "2026-12-09T00:00:00.000Z",
  });
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/preview",
    () => ({
      "projects/alpha.md": [
        "---",
        'type: "Project"',
        'title: "Alpha"',
        "lint_warnings:",
        "  - id: lint_same_page",
        '    claim: "Date conflict"',
        '    concern: "May 1 vs July 9"',
        '    source_ref: "projects/alpha.md:L3"',
        "    source_line: 3",
        "    severity: high",
        '    checked_by: "llama-3.3-8b (heterogeneous)"',
        "---",
        "",
        "# Alpha",
        "",
        "Launch details reference ^[topics/architecture.md:L18-27].",
      ].join("\n"),
      "topics/architecture.md": [
        "---",
        'type: "Topic"',
        'title: "Architecture"',
        "---",
        "",
        "# Architecture",
        "",
        "Canonical details.",
      ].join("\n"),
    }),
  );

  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/wiki-preview", element: <WikiPreviewPage /> }],
    {
      initialEntries: [
        "/t/tenant-northstar/wiki-preview?page=projects%2Falpha.md",
      ],
    },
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

  const archChip = await screen.findByRole(
    "link",
    { name: "topics/architecture.md:L18-27" },
    { timeout: 15_000 },
  );
  expect(archChip).toHaveAttribute(
    "href",
    "/t/tenant-northstar/wiki-preview?page=topics%2Farchitecture.md#L18-27",
  );

  // Same-page lint jump works via pageResource={path} even with no `resource:` frontmatter.
  expect(
    await screen.findByRole("button", {
      name: /Jump to source.*projects\/alpha\.md:L3/u,
    }),
  ).toBeVisible();

  // Clicking Request fix dispatches a durable TeamHub Wiki correction annotation + targeted refresh.
  const createdCorrections: unknown[] = [];
  const requestedRefreshes: unknown[] = [];
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/personal-wiki/annotations",
    ({ body }) => {
      createdCorrections.push(body);
      return {
        created_at: "2026-12-13T00:00:00Z",
        created_by_actor_id: "actor-human",
        id: "ann_preview_1",
        owner_actor_id: "actor-human",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-13T00:00:00Z",
        ...(body as Record<string, unknown>),
      };
    },
  );
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/personal-wiki/refresh",
    ({ body }) => {
      requestedRefreshes.push(body);
      return { refresh_status: "accepted", wiki_id: "wiki-tenant-northstar" };
    },
  );

  fireEvent.click(screen.getByRole("button", { name: /^Request fix for / }));
  await waitFor(() => {
    expect(createdCorrections).toHaveLength(1);
  });
  expect(createdCorrections[0]).toMatchObject({
    kind: "correction",
    page_key: "projects/alpha",
    target_section: "projects/alpha.md:L3",
  });
  await waitFor(() => {
    expect(requestedRefreshes).toHaveLength(1);
  });
  expect(requestedRefreshes[0]).toEqual({ page_keys: ["projects/alpha.md"] });
  expect(await screen.findByText("Fix requested")).toBeVisible();
}, 20_000);
