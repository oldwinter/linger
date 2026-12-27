import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setReadOnlyBlockNoteDocumentForTest } from "@/components/read-only-blocknote-document-loader";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { localCalendarDay } from "@/features/memory/on-this-day";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import {
  clearAllRecentWikiPages,
  recordRecentWikiPage,
} from "./recent-wiki-pages";
import { translate } from "@/i18n/language";
import { WikiHomePage } from "./wiki-home-page";
import { wikiMessages as m } from "./wiki.messages";
import {
  serveWikiDocuments,
  serveWikiStatus,
  wikiDocument,
} from "./wiki.test-support";

beforeEach(() => {
  setReadOnlyBlockNoteDocumentForTest(({ markdown }) => (
    <article>{markdown}</article>
  ));
});

afterEach(() => {
  clearAllRecentWikiPages();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("waits with the page Another Me finished yesterday until it is opened", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12));
  const runtime = createTestTeamHubRuntime();
  const page = wikiDocument("project-one", "Launch.md", "wiki_page");
  page.from[0]!.page_key = "projects/launch.md";
  page.updated_at = new Date(2026, 10, 15, 23, 10).toISOString();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [page],
    page: { has_more: false },
  });
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki"] },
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
  const callout = await screen.findByRole("complementary", {
    name: translate(m.updatedYesterdayByAnotherMe),
  });
  expect(
    within(callout).getByText(translate(m.updatedYesterdayByAnotherMe)),
  ).toBeVisible();
  expect(within(callout).getByRole("link", { name: "Launch" })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/documents/project-one",
  );
  recordRecentWikiPage("account-jenny", "tenant-northstar", {
    id: "project-one",
    name: "Launch",
    openedAt: new Date().toISOString(),
    path: "/t/tenant-northstar/documents/project-one",
  });
  await waitFor(() =>
    expect(
      screen.queryByRole("complementary", {
        name: translate(m.updatedYesterdayByAnotherMe),
      }),
    ).toBeNull(),
  );
});
it("shows real collection pages on the Wiki tab and returns to Profile", async () => {
  const runtime = createTestTeamHubRuntime();
  const page = wikiDocument("project-one", "Launch.md", "wiki_page");
  page.from[0]!.page_key = "projects/launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [page],
    page: { has_more: false },
  });
  const router = createMemoryRouter(
    [
      { path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> },
      {
        path: "/t/:tenantId/documents/:documentId",
        element: <div>Document</div>,
      },
    ],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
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
  expect(await screen.findByRole("link", { name: /Launch/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/documents/project-one",
  );
  fireEvent.click(screen.getByRole("tab", { name: "Profile" }));
  expect(screen.getByRole("tab", { name: "Profile" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.queryByRole("link", { name: /Launch/ })).toBeNull();
});

it("shows the pages a refresh has written as ordinary cards that open as pages", async () => {
  const runtime = createTestTeamHubRuntime();
  const published = wikiDocument("project-one", "Launch.md", "wiki_page");
  published.from[0]!.page_key = "projects/launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [published],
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
      "projects/atlas.md": `---\n${JSON.stringify({ type: "Project", title: "Project Atlas", description: "Delivery analytics migration" })}\n---\n\n# Project Atlas\n\nBudget USD 210,000.\n`,
      "contacts/tom.md": `---\n${JSON.stringify({ type: "Contact", title: "Tom Becker", description: "Northwind sponsor" })}\n---\n\n# Tom Becker\n`,
    }),
  );
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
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
  const atlas = await screen.findByRole("link", { name: /Project Atlas/ });
  expect(atlas).toHaveTextContent("Delivery analytics migration");
  expect(atlas).not.toHaveTextContent("Updating");
  expect(atlas).toHaveAttribute(
    "href",
    "/t/tenant-northstar/wiki-preview?page=projects%2Fatlas.md",
  );
  expect(screen.getByRole("link", { name: /Launch/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/documents/project-one",
  );
  expect(screen.getByRole("link", { name: /Tom Becker/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/wiki-preview?page=contacts%2Ftom.md",
  );
  expect(screen.getByRole("status")).toHaveTextContent(
    "Another Me is writing your Wiki",
  );
  expect(
    screen.getByRole("link", { name: "Read 2 pages written so far" }),
  ).toHaveAttribute("href", "/t/tenant-northstar/library/wiki/writing");
  const writing = screen.getByRole("region", {
    name: translate(m.wikiBeingWritten),
  });
  expect(writing).toHaveTextContent("Tom Becker");
  expect(writing).toHaveTextContent(
    translate(m.pagesWrittenSoFar, { count: 2 }),
  );
  expect(
    within(writing).getByRole("link", { name: translate(m.openPage) }),
  ).toHaveAttribute(
    "href",
    "/t/tenant-northstar/wiki-preview?page=contacts%2Ftom.md",
  );
  expect(
    screen.queryByText(
      "Topics appear as LingerX learns from your chats, meetings and Library pages.",
    ),
  ).toBeNull();
});

it("opens a random Wiki page from Surprise me", async () => {
  const runtime = createTestTeamHubRuntime();
  const launch = wikiDocument("project-one", "Launch.md", "wiki_page");
  launch.from[0]!.page_key = "projects/launch.md";
  const pricing = wikiDocument("topic-pricing", "Pricing.md", "wiki_page");
  pricing.from[0]!.page_key = "topics/pricing.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [launch, pricing],
    page: { has_more: false },
  });
  const router = renderWikiHome(runtime);
  // Both pages are listed before the action can choose between them.
  await screen.findByRole("link", { name: /Pricing/ });
  expect(screen.getByRole("link", { name: "Knowledge Graph" })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/library/wiki/graph",
  );
  vi.spyOn(Math, "random").mockReturnValue(0);

  fireEvent.click(screen.getByRole("button", { name: "Surprise me" }));

  expect(router.state.location.pathname).toBe(
    "/t/tenant-northstar/documents/project-one",
  );
  expect(await screen.findByText("Document")).toBeVisible();
});

it("offers no Surprise me before the Wiki has pages", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  renderWikiHome(runtime);
  // The listing settles before the action's absence means anything.
  expect(
    await screen.findByText("Give LingerX something to read"),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Surprise me" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Knowledge Graph" })).toBeNull();
});

it("shows the actionable failure reason when the latest Wiki refresh failed", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    failure_reason: "runtime_incompatible",
    id: "wiki-tenant-northstar",
    latest_refresh_id: "refresh-2",
    owner_actor_id: "actor-human",
    published_generation: 0,
    state: "failed",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  renderWikiHome(runtime);
  const trigger = await screen.findByRole("button", {
    name: "Wiki update paused — update your local Runtime or check its model setting.",
  });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Wiki update paused — update your local Runtime or check its model setting.",
  );
  expect(
    screen.getByRole("link", { name: "Open Settings › Computers" }),
  ).toHaveAttribute("href", "/t/tenant-northstar/settings/computers");
});

it("never renders a Human Publish command", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [wikiDocument("page-one", "Page one", "wiki_page")],
    page: { has_more: false },
  });
  renderWikiHome(runtime);

  expect(
    await screen.findByRole("heading", { name: "Wiki", level: 1 }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: /publish/i })).toBeNull();
});

/** The Wiki home beside the page route a card opens. */
function renderWikiHome(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const router = createMemoryRouter(
    [
      { path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> },
      {
        path: "/t/:tenantId/documents/:documentId",
        element: <div>Document</div>,
      },
      {
        path: "/t/:tenantId/library/wiki/graph",
        element: <div>Timeline</div>,
      },
    ],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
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
  return router;
}

it("features an earlier Daily and opens that day on the timeline", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  const today = localCalendarDay();
  const week = calendarShift(today, -7);
  const entry = (day: string): TeamHubMemoryEntry => ({
    id: `daily-${day}`,
    kind: "daily",
    path: `timeline/daily/${day}.md`,
    date: day,
    title: `Daily ${day}`,
    summary: `What happened on ${day}`,
    updated_at: `${day}T00:00:00Z`,
    content: `---\ndescription: What happened on ${day}\n---\n`,
  });
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
    items: [entry(today), entry(week)],
  }));
  const router = renderWikiHome(runtime);
  const recall = await screen.findByRole("region", { name: "A week ago" });
  expect(recall).toHaveTextContent(`What happened on ${week}`);
  fireEvent.click(
    within(recall).getByRole("button", { name: `Open Daily for ${week}` }),
  );
  expect(router.state.location.pathname).toBe(
    "/t/tenant-northstar/library/wiki/graph",
  );
  expect(router.state.location.search).toBe(`?day=${week}`);
  expect(screen.getByText("Timeline")).toBeTruthy();
});

it("searches pages across Projects, Topics, People, and Companies on the Wiki tab", async () => {
  const runtime = createTestTeamHubRuntime();
  const project = wikiDocument("project-atlas", "Atlas Launch.md", "wiki_page");
  project.from[0]!.page_key = "projects/atlas-launch.md";
  const topic = wikiDocument("topic-atlas", "Atlas Metrics.md", "wiki_page");
  topic.from[0]!.page_key = "topics/atlas-metrics.md";
  const person = wikiDocument("contact-maya", "Maya Lin.md", "wiki_page");
  person.from[0]!.page_key = "contacts/maya-lin.md";
  const company = wikiDocument("client-acme", "Acme Corp.md", "wiki_page");
  company.from[0]!.page_key = "clients/acme-corp.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [project, topic, person, company],
    page: { has_more: false },
  });
  renderWikiHome(runtime);

  const search = await screen.findByRole("searchbox", {
    name: translate(m.searchWikiPages),
  });
  expect(search).toHaveAttribute(
    "placeholder",
    translate(m.searchWikiPlaceholder),
  );
  expect(
    document
      .querySelector(".wiki-home-header")
      ?.classList.contains("flex-wrap"),
  ).toBe(true);

  fireEvent.change(search, { target: { value: "atlas" } });
  const results = screen.getByRole("region", {
    name: translate(m.searchResults),
  });
  expect(
    within(results).getByText(
      translate(m.searchMatchesAcross, {
        matches: translate(m.searchMatchCount, { count: 2 }),
        collections: translate(m.searchCollectionCount, { count: 2 }),
      }),
    ),
  ).toBeVisible();
  expect(
    within(results).getByRole("link", { name: /Atlas Launch/ }),
  ).toBeVisible();
  expect(
    within(results).getByRole("link", { name: /Atlas Metrics/ }),
  ).toBeVisible();
  expect(within(results).queryByRole("link", { name: /Maya Lin/ })).toBeNull();

  // Matches across People and Companies too.
  fireEvent.change(search, { target: { value: "Acme" } });
  expect(
    within(results).getByRole("link", { name: /Acme Corp/ }),
  ).toBeVisible();

  // No matches state offers Clear search.
  fireEvent.change(search, { target: { value: "nonexistent" } });
  expect(
    within(results).getByText(
      translate(m.noPagesMatch, { query: "nonexistent" }),
    ),
  ).toBeVisible();
  fireEvent.click(
    within(results).getByRole("button", { name: translate(m.clearSearch) }),
  );
  expect(search).toHaveValue("");
  expect(
    screen.queryByRole("region", { name: translate(m.searchResults) }),
  ).toBeNull();

  // Inline clear button clears query.
  fireEvent.change(search, { target: { value: "Maya" } });
  fireEvent.click(
    screen.getByRole("button", { name: translate(m.clearSearch) }),
  );
  expect(search).toHaveValue("");
});

function calendarShift(day: string, delta: number): string {
  const [year, month, date] = day.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  return new Date(Date.UTC(year, month - 1, date + delta))
    .toISOString()
    .slice(0, 10);
}

it("does not request the personal wiki graph before a Wiki generation is published", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    id: "wiki-tenant-northstar",
    owner_actor_id: "actor-human",
    published_generation: 0,
    state: "idle",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  const getGraph = vi.spyOn(
    runtime.client,
    "getPersonalKnowledgeGraphVisualization",
  );
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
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
    await screen.findByText("Give LingerX something to read"),
  ).toBeVisible();
  expect(screen.getByRole("link", { name: /Projects/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/library/wiki/projects",
  );
  expect(getGraph).not.toHaveBeenCalled();
});

it("merges debounced server hybrid semantic hits, shows mode badge, and supports keyboard navigation", async () => {
  const runtime = createTestTeamHubRuntime();
  const project = wikiDocument("project-atlas", "Atlas Launch.md", "wiki_page");
  project.from[0]!.page_key = "projects/atlas-launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [project],
    page: { has_more: false },
  });
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/search",
    () => ({
      items: [
        {
          collection: "decisions",
          document_id: "doc-adr-001",
          heading: "Memory Budget",
          match_source: "semantic" as const,
          page_key: "decisions/adr-001.md",
          score: 0.93,
          snippet: "Bounded batch sizing keeps 24 GB Mac inference responsive.",
          title: "ADR-001 Local Cache",
        },
        {
          collection: "projects",
          document_id: "project-atlas",
          match_source: "hybrid" as const,
          page_key: "projects/atlas-launch.md",
          score: 0.88,
          snippet: "Atlas rollout milestones and guardrails.",
          title: "Atlas Launch",
        },
      ],
      latency_ms: 19,
      mode: "hybrid" as const,
      reranked: true,
    }),
  );
  const router = renderWikiHome(runtime);

  const search = await screen.findByRole("searchbox", {
    name: translate(m.searchWikiPages),
  });
  fireEvent.change(search, { target: { value: "atlas" } });

  // Local instant hit appears immediately on the first frame.
  expect(screen.getByRole("link", { name: /Atlas Launch/ })).toBeVisible();

  // After debounce settles, semantic custom-collection hit and hybrid badge appear.
  const semanticLink = await screen.findByRole("link", {
    name: /ADR-001 Local Cache/,
  });
  expect(semanticLink).toHaveAttribute(
    "href",
    "/t/tenant-northstar/documents/doc-adr-001",
  );
  expect(screen.getByText(translate(m.searchModeHybridReranked))).toBeVisible();
  expect(screen.getByText(translate(m.semanticMatchBadge))).toBeVisible();

  // Keyboard ArrowDown highlights results and Enter opens the selected page.
  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(search, { key: "Enter" });

  await waitFor(() =>
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/documents/doc-adr-001",
    ),
  );
});

it("keeps instant local results and shows keyword fallback badge when backend degrades to lexical", async () => {
  const runtime = createTestTeamHubRuntime();
  const project = wikiDocument("project-atlas", "Atlas Launch.md", "wiki_page");
  project.from[0]!.page_key = "projects/atlas-launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [project],
    page: { has_more: false },
  });
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/search",
    () => ({
      items: [
        {
          collection: "projects",
          document_id: "project-atlas",
          match_source: "lexical" as const,
          page_key: "projects/atlas-launch.md",
          score: 0.72,
          snippet: "Atlas launch checklist.",
          title: "Atlas Launch",
        },
      ],
      latency_ms: 6,
      mode: "lexical" as const,
      reranked: false,
    }),
  );
  renderWikiHome(runtime);

  const search = await screen.findByRole("searchbox", {
    name: translate(m.searchWikiPages),
  });
  fireEvent.change(search, { target: { value: "atlas" } });

  expect(await screen.findByText(translate(m.searchModeLexical))).toBeVisible();
  expect(screen.getByRole("link", { name: /Atlas Launch/ })).toBeVisible();
});

it("defaults to Profile before any Wiki pages exist and triggers targeted page refresh when pages exist", async () => {
  const emptyRuntime = createTestTeamHubRuntime();
  serveWikiDocuments(emptyRuntime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  serveWikiStatus(emptyRuntime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    id: "wiki-tenant-northstar",
    owner_actor_id: "actor-human",
    published_generation: 0,
    state: "idle",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  const emptyRouter = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki"] },
  );
  const firstView = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={emptyRuntime}>
        <RouterProvider router={emptyRouter} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.getByRole("tab", { name: "Profile" })).toHaveAttribute(
      "aria-selected",
      "true",
    ),
  );
  firstView.unmount();

  const runtime = createTestTeamHubRuntime();
  const page = wikiDocument("project-one", "Launch.md", "wiki_page");
  page.from[0]!.page_key = "projects/launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [page],
    page: { has_more: false },
  });
  const refreshBodies: unknown[] = [];
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/personal-wiki/refresh",
    ({ body }) => {
      refreshBodies.push(body);
      return { outcome: "accepted" as const, refresh_id: "refresh_target_1" };
    },
  );
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki"] },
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
  expect(await screen.findByRole("link", { name: "Launch" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "Wiki" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh Launch" }));
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Launch: Wiki refresh started.",
  );
  expect(refreshBodies).toEqual([{ page_keys: ["projects/launch.md"] }]);
});

it("supports WAI-ARIA roving tabIndex and Arrow/Home/End navigation on Wiki/Profile tabs", async () => {
  const runtime = createTestTeamHubRuntime();
  const page = wikiDocument("project-one", "Launch.md", "wiki_page");
  page.from[0]!.page_key = "projects/launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [page],
    page: { has_more: false },
  });
  renderWikiHome(runtime);

  const wikiTab = await screen.findByRole("tab", { name: "Wiki" });
  const profileTab = screen.getByRole("tab", { name: "Profile" });
  expect(wikiTab).toHaveAttribute("aria-selected", "true");
  expect(wikiTab).toHaveAttribute("tabindex", "0");
  expect(profileTab).toHaveAttribute("tabindex", "-1");

  wikiTab.focus();
  fireEvent.keyDown(wikiTab, { key: "ArrowRight" });
  expect(profileTab).toHaveFocus();
  expect(profileTab).toHaveAttribute("aria-selected", "true");
  expect(profileTab).toHaveAttribute("tabindex", "0");
  expect(wikiTab).toHaveAttribute("tabindex", "-1");

  fireEvent.keyDown(profileTab, { key: "Home" });
  expect(wikiTab).toHaveFocus();
  expect(wikiTab).toHaveAttribute("aria-selected", "true");

  fireEvent.keyDown(wikiTab, { key: "End" });
  expect(profileTab).toHaveFocus();
  expect(profileTab).toHaveAttribute("aria-selected", "true");

  fireEvent.keyDown(profileTab, { key: "ArrowLeft" });
  expect(wikiTab).toHaveFocus();
  expect(wikiTab).toHaveAttribute("aria-selected", "true");
});

it("displays and searches ADRs, Runbooks, and Ideas collections on Wiki home", async () => {
  const runtime = createTestTeamHubRuntime();
  const adr = wikiDocument("adr-river", "River Queue Choice.md", "wiki_page");
  adr.from[0]!.page_key = "adrs/river-queue-choice.md";
  const runbook = wikiDocument(
    "runbook-mig",
    "Migration Recovery.md",
    "wiki_page",
  );
  runbook.from[0]!.page_key = "runbooks/migration-recovery.md";
  const idea = wikiDocument(
    "idea-proposal",
    "Cross-Bot Proposals.md",
    "wiki_page",
  );
  idea.from[0]!.page_key = "ideas/cross-bot-proposals.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [adr, runbook, idea],
    page: { has_more: false },
  });
  renderWikiHome(runtime);

  expect(
    await screen.findByRole("link", { name: /River Queue Choice/ }),
  ).toHaveAttribute("href", "/t/tenant-northstar/documents/adr-river");
  expect(
    screen.getByRole("link", { name: /Migration Recovery/ }),
  ).toHaveAttribute("href", "/t/tenant-northstar/documents/runbook-mig");
  expect(
    screen.getByRole("link", { name: /Cross-Bot Proposals/ }),
  ).toHaveAttribute("href", "/t/tenant-northstar/documents/idea-proposal");
  expect(screen.getByRole("heading", { name: "Idea notes" })).toBeVisible();
  expect(screen.queryByRole("link", { name: /Monthly receipts/ })).toBeNull();
  act(() => {
    setExperimentalFeatureEnabled(undefined, "life-alchemy", true);
  });
  expect(
    screen.getByRole("link", { name: /Monthly receipts/ }),
  ).toHaveAttribute("href", "/t/tenant-northstar/library/life-alchemy");

  const search = screen.getByRole("searchbox", {
    name: translate(m.searchWikiPages),
  });
  fireEvent.change(search, { target: { value: "Migration" } });
  const results = screen.getByRole("region", {
    name: translate(m.searchResults),
  });
  expect(
    within(results).getByRole("link", { name: /Migration Recovery/ }),
  ).toBeVisible();
});

it("shows the first rows of each card and lets the next one peek in, out of reach", async () => {
  const runtime = createTestTeamHubRuntime();
  const pages = ["Atlas", "Beacon", "Comet", "Delta"].map((name, index) => {
    const page = wikiDocument(`project-${index}`, `${name}.md`, "wiki_page");
    page.from[0]!.page_key = `projects/${name.toLowerCase()}.md`;
    return page;
  });
  serveWikiDocuments(runtime).mockResolvedValue({
    items: pages,
    page: { has_more: false },
  });
  const days = [1, 2, 3, 4, 5, 6, 7].map((day) => `2026-09-0${day}`);
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
    items: days.map((day) => ({
      id: day,
      kind: "daily",
      path: `timeline/daily/${day}.md`,
      date: day,
      title: `Daily ${day}`,
      summary: `Summary ${day}`,
      updated_at: `${day}T00:00:00Z`,
      // The list leaves out each report's body, as the Memory service does.
      content: "",
    })),
  }));
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/memory/{entryId}",
    ({ params: { entryId = "" } }) => ({
      id: entryId,
      kind: "daily",
      path: `timeline/daily/${entryId}.md`,
      date: entryId,
      title: `Daily ${entryId}`,
      summary: `Summary ${entryId}`,
      updated_at: `${entryId}T00:00:00Z`,
      content: "## Tomorrow Focus\n\n- Ship the launch plan\n",
    }),
  );
  const router = createMemoryRouter(
    [
      { path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> },
      { path: "/t/:tenantId/library/wiki/graph", element: <div>Timeline</div> },
    ],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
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

  const latest = await screen.findByRole("button", {
    name: "Open Daily for 2026-09-07",
  });
  expect(latest).toHaveTextContent("Summary 2026-09-07");
  await waitFor(() =>
    expect(latest).toHaveTextContent("Next Ship the launch plan"),
  );
  expect(
    runtime.server.requestsTo("GET", "/v0/tenants/{tenantId}/memory/{entryId}"),
  ).toHaveLength(1);
  expect(
    screen.getByRole("button", { name: "Open Daily for 2026-09-06" }),
  ).not.toHaveTextContent("Next");
  expect(
    screen.getAllByRole("button", { name: /^Open Daily for/ }),
  ).toHaveLength(5);
  const peekingDay = screen.getByText("Summary 2026-09-02").closest("[inert]");
  expect(peekingDay).toHaveAttribute("aria-hidden", "true");
  expect(screen.queryByText("Summary 2026-09-01")).toBeNull();

  const topicLinks = screen.getAllByRole("link", {
    name: /Atlas|Beacon|Comet|Delta/,
  });
  expect(topicLinks).toHaveLength(3);
  for (const link of topicLinks) {
    expect(link).toHaveClass("wiki-card-row", "min-w-0");
  }
  const peekingPage = screen.getByText("Delta").closest("[inert]");
  expect(peekingPage).toHaveAttribute("aria-hidden", "true");
  expect(
    screen
      .getAllByRole("link", { name: /View all/ })
      .map((link) => link.getAttribute("href")),
  ).toEqual([
    "/t/tenant-northstar/library/wiki/graph",
    "/t/tenant-northstar/library/wiki/projects",
  ]);

  fireEvent.click(latest);
  expect(await screen.findByText("Timeline")).toBeVisible();
  expect(router.state.location.search).toBe("?day=2026-09-07");
});

it("defaults an empty Wiki with pending Agent proposals to the Wiki tab with a count badge", async () => {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/documents", () => ({
    items: [],
    page: { has_more: false, next_cursor: "" },
  }));
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/proposals",
    () => ({
      items: [
        {
          content: "Adopt River on PostgreSQL.",
          created_at: "2026-12-13T01:00:00Z",
          decision_note: "",
          id: "wprop_home_1",
          kind: "add_adr",
          owner_actor_id: "actor_owner",
          page_key: "adrs/river-queue",
          proposer_actor_id: "actor_arch",
          proposer_display_name: "Architecture Bot",
          source_refs: ["PR #789"],
          status: "pending",
          target_section: "Decision",
          tenant_id: "tenant-northstar",
          title: "Adopt River on PostgreSQL",
          updated_at: "2026-12-13T01:00:00Z",
        },
      ],
      pending_count: 1,
    }),
  );

  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki"] },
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

  const wikiTab = await screen.findByRole("tab", { name: /^Wiki/ });
  await waitFor(() => {
    expect(wikiTab).toHaveAttribute("aria-selected", "true");
  });
  expect(wikiTab).toHaveTextContent("1");
  expect(await screen.findByText("Adopt River on PostgreSQL")).toBeVisible();
});

it("hides empty ADRs, Runbooks, and Dev sources in Everyday Mode while keeping them in Engineering Mode", async () => {
  const makeModeValue = (simple: boolean) => ({
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    createRoom: vi.fn(),
    direct: true,
    explore: vi.fn(),
    inChat: false,
    invitation: undefined,
    invite: vi.fn(),
    markExplored: vi.fn(),
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    preview: false,
    reason: undefined,
    request: undefined,
    returnToChat: vi.fn(),
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple,
  });

  const runtime = createTestTeamHubRuntime();
  const project = wikiDocument("project-one", "Launch.md", "wiki_page");
  project.from[0]!.page_key = "projects/launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [project],
    page: { has_more: false },
  });

  const renderWithMode = (simple: boolean) => {
    const router = createMemoryRouter(
      [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
      { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
    );
    return render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext value={makeModeValue(simple)}>
            <RouterProvider router={router} />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
  };

  const everyday = renderWithMode(true);
  expect(await screen.findByRole("link", { name: /Launch/ })).toBeVisible();
  expect(screen.queryByRole("heading", { name: translate(m.adrs) })).toBeNull();
  expect(
    screen.queryByRole("heading", { name: translate(m.runbooks) }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: translate(m.devSourcesAction) }),
  ).toBeNull();
  everyday.unmount();

  const engineering = renderWithMode(false);
  expect(await screen.findByRole("link", { name: /Launch/ })).toBeVisible();
  expect(
    screen.getByRole("heading", { name: translate(m.adrs) }),
  ).toBeVisible();
  expect(
    screen.getByRole("heading", { name: translate(m.runbooks) }),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: translate(m.devSourcesAction) }),
  ).toBeVisible();
  engineering.unmount();
});
