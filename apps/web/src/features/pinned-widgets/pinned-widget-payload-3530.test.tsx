import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { tenantRoutinesQueryOptions } from "@/features/routines/routines-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LivePanelCard } from "./live-panel-card";
import { LivePanelCreatorDialog } from "./live-panel-creator-dialog";
import { LivePanelShareDialog } from "./live-panel-share-dialog";
import { LivePanelsSidebarTab } from "./live-panels-sidebar-tab";
import type { LivePanelSpec } from "./live-panels-api";
import {
  normalizeSharedPanel,
  normalizeWidget,
} from "./pinned-widget-normalize";
import {
  createPinnedWidget,
  listPinnedWidgets,
  MAX_DESKTOP_PINNED_WIDGETS,
  MAX_PINNED_WIDGETS,
  pinnedWidgetsQueryKey,
  upsertPinnedWidgetInCache,
  type PinnedWidget,
  type PinnedWidgetListResponse,
} from "./pinned-widgets-api";
import { PinnedWidgetsPage } from "./pinned-widgets-page";
import { SharedLivePanelPage } from "./shared-live-panel-page";
import TearOffCard, { setTearOffPreviewDelayMsForTest } from "./tear-off-card";

const SHARE_TOKEN = "panel_share_abcdefghijklmnopqrstuvwx";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function makeWidget(overrides: Partial<PinnedWidget> = {}): PinnedWidget {
  return {
    created_at: "2026-12-07T10:00:00Z",
    desktop_pinned: false,
    html_fragment: "<div>ok</div>",
    id: "pw_1",
    owner_actor_id: "actor-1",
    size_preset: "medium",
    source_message_id: "msg-42",
    source_room_id: "room-alpha",
    tenant_id: "tenant-1",
    title: "Sprint launch tracker",
    updated_at: "2026-12-07T12:30:00Z",
    ...overrides,
  } as PinnedWidget;
}

function makeLiveWidget(overrides: Partial<PinnedWidget> = {}): PinnedWidget {
  const spec: LivePanelSpec = {
    blocks: [
      {
        id: "metrics",
        kind: "metric_grid",
        metrics: [
          {
            id: "m1",
            label: "Shipped",
            tone: "positive",
            value: "4",
          },
        ],
        title: "Today",
      },
    ],
    subtitle: "Morning pulse",
    template_kind: "briefing_dashboard",
    version: 1,
  };
  return makeWidget({
    dock_sidebar: true,
    html_fragment: "<section>panel</section>",
    id: "lp_1",
    panel_kind: "live_panel",
    panel_spec: spec,
    title: "Daily Operations",
    ...overrides,
  });
}

function providers(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  node: ReactNode,
) {
  return (
    <QueryClientProvider client={createQueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AirgapProvider initialState={{ available: true, enabled: false }}>
          <MemoryRouter>{node}</MemoryRouter>
        </AirgapProvider>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  setTearOffPreviewDelayMsForTest(null);
});

describe("pinned widget malformed payloads (#3530)", () => {
  it("drops malformed shares and never treats a null id as revoking", async () => {
    const runtime = createTestTeamHubRuntime();
    const widget = makeLiveWidget();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({
        items: [
          null,
          [],
          { id: null, title: "x" },
          {
            id: "s1",
            share_url: { bad: 1 },
            title: { bad: 1 },
          },
        ],
      }),
    );

    render(
      providers(
        runtime,
        <LivePanelShareDialog
          onClose={() => undefined}
          open
          tenantId="tenant-1"
          widget={widget}
        />,
      ),
    );

    const revoke = await screen.findByRole("button", { name: "Revoke" });
    expect(revoke).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Revoking…" })).toBeNull();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("rejects a non-array share list and a null create response without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    const widget = makeLiveWidget({ title: "Shareable panel" });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({ items: {} }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => null,
    );

    render(
      providers(
        runtime,
        <LivePanelShareDialog
          onClose={() => undefined}
          open
          tenantId="tenant-1"
          widget={widget}
        />,
      ),
    );

    expect(await screen.findByText("No active share links yet.")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Create snapshot link" }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(/TypeError|not a function|null/i);
  });

  it("keeps a safe share URL when the title is an object", async () => {
    const runtime = createTestTeamHubRuntime();
    const widget = makeLiveWidget({ title: "Shareable panel" });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({
        share: {
          id: "s2",
          share_url: "https://example.com/s/panel/abc",
          title: { bad: 1 },
        },
      }),
    );

    render(
      providers(
        runtime,
        <LivePanelShareDialog
          onClose={() => undefined}
          open
          tenantId="tenant-1"
          widget={widget}
        />,
      ),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Create snapshot link" }),
    );
    expect(
      await screen.findByTestId("live-panel-unsafe-share-url-notice"),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open page" })).toBeNull();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("sends one PATCH and one DELETE for same-tick triple clicks, then allows retry", async () => {
    setTearOffPreviewDelayMsForTest(0);
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const settings = { days: 7, room_ids: ["r"], seconds: 180 };
    const card = {
      created_at: "2026-12-12T00:00:00Z",
      desktop_pinned: false,
      html_fragment: "<div></div>",
      id: "pw",
      owner_actor_id: "a",
      size_preset: "wide" as const,
      source_message_id: "m",
      source_room_id: "r",
      summary_json: { briefing: settings },
      tenant_id: tenantId,
      title: "Commute",
      updated_at: "2026-12-12T00:00:00.123456Z",
    };
    let patches = 0;
    let deletes = 0;
    let failPatch = true;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        desktop_pinned_count: 0,
        items: [card],
        max_desktop_pinned: 3,
        max_widgets: 20,
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/briefing",
        () => ({ outline: ["Ready"], outline_id: "content" }),
      )
      .on("PATCH", "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}", () => {
        patches += 1;
        if (failPatch) {
          failPatch = false;
          return new Response(null, { status: 500 });
        }
        return {
          ...card,
          title: "Commute updated",
          updated_at: "2026-12-12T01:00:00Z",
        };
      })
      .on("DELETE", "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}", () => {
        deletes += 1;
        return new Response(null, { status: 204 });
      });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TearOffCard rooms={[]} source={{ tenantId, widgetId: "pw" }} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "45 sec" }));
    const save = await screen.findByRole("button", { name: "Save changes" });
    fireEvent.click(save);
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(patches).toBe(1));
    const retry = await screen.findByRole("button", { name: "Save changes" });
    fireEvent.click(retry);
    await waitFor(() => expect(patches).toBe(2));

    const remove = screen.getByRole("button", { name: "Remove card" });
    fireEvent.click(remove);
    const confirm = screen.getByRole("button", { name: "Confirm removal" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(deletes).toBe(1));
  });

  it("renders pinned cards when manifests and fragments are malformed", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const bad = makeWidget({
      html_fragment: null as unknown as string,
      id: "bad-html",
      summary_json: {
        metrics: [null, { label: { bad: 1 }, value: { bad: 2 } }],
      } as never,
      title: { bad: 1 } as unknown as string,
    });
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [null, [], bad],
      }))
      .on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
        items: [null, [], { name: { bad: 1 }, skill_id: "ok-skill" }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }));

    render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Pinned live cards")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("renders the sidebar when skill manifests are not an array and a fragment is an object", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [
          makeLiveWidget({
            html_fragment: { bad: 1 } as unknown as string,
          }),
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
        items: {},
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }));

    render(
      providers(
        runtime,
        <LivePanelsSidebarTab hidden={false} tenantId="tenant-1" />,
      ),
    );

    expect(await screen.findByTestId("live-panel-card-lp_1")).toBeTruthy();
  });

  it("renders a shared panel when title and description are objects", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", "/v0/shared-live-panels/read", () => ({
      description: { bad: 1 },
      mode: "snapshot",
      published_at: "2026-12-15T08:00:00Z",
      spec: {
        blocks: [],
        template_kind: "custom",
        version: 1,
      },
      template_kind: "custom",
      title: { bad: 1 },
    }));

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/s/panel/${SHARE_TOKEN}`]}>
            <Routes>
              <Route element={<SharedLivePanelPage />} path="/s/panel/:token" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("shared-live-panel-mode-badge"),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("Can't reach LingerX");
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("renders a live panel card when title, subtitle, and metrics are objects", () => {
    const widget = makeLiveWidget({
      panel_spec: {
        blocks: [
          {
            id: "metrics",
            kind: "metric_grid",
            metrics: [null, { label: { bad: 1 }, value: { bad: 2 } }],
            title: "Metrics",
          },
        ],
        subtitle: { bad: 1 },
        template_kind: "briefing_dashboard",
        version: 1,
      } as unknown as LivePanelSpec,
      title: { bad: 1 } as unknown as string,
    });

    render(
      providers(
        createTestTeamHubRuntime(),
        <LivePanelCard
          rooms={[]}
          routines={[]}
          skills={[]}
          tenantId="tenant-1"
          widget={widget}
        />,
      ),
    );

    expect(screen.getByTestId("live-panel-card-lp_1")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("renders deep live panel blocks with malformed habit, chart, action, and todo fields", () => {
    const widget = makeLiveWidget({
      panel_spec: {
        blocks: [
          {
            habits: [
              null,
              [],
              {
                best_streak: 2,
                current_today: 1,
                history: [{ completed: true, date: "2026-12-20", value: 1 }],
                id: "h1",
                name: { bad: 1 },
                streak_days: 2,
                target_per_day: 1,
                unit: { bad: 2 },
              },
            ],
            id: "blk-habit",
            kind: "habit_tracker",
            title: "Habits",
          },
          {
            chart_type: "table",
            id: "blk-chart",
            kind: "chart",
            points: [
              null,
              {
                category: { bad: 1 },
                label: { bad: 2 },
                note: { bad: 3 },
                value: 12,
              },
              {
                category: "Ops",
                label: "Tue",
                note: "steady",
                value: 18,
              },
            ],
            title: "Trend",
            unit: { bad: 4 },
          },
          {
            actions: [
              null,
              {
                action_kind: "refresh_panel",
                description: { bad: 2 },
                id: "a1",
                label: { bad: 1 },
                safety_level: "read_only",
              },
            ],
            id: "blk-action",
            kind: "action_bar",
            title: "Actions",
          },
          {
            id: "blk-todo",
            items: [
              null,
              {
                done: false,
                due_label: { bad: 2 },
                id: "t1",
                priority: "high",
                text: { bad: 1 },
              },
            ],
            kind: "todo_list",
            title: "Todos",
          },
        ],
        subtitle: "Deep check",
        template_kind: "custom",
        version: 1,
      } as unknown as LivePanelSpec,
    });

    render(
      providers(
        createTestTeamHubRuntime(),
        <LivePanelCard
          rooms={[]}
          routines={[]}
          skills={[]}
          tenantId="tenant-1"
          widget={widget}
        />,
      ),
    );

    expect(screen.getByTestId("live-panel-block-blk-habit")).toBeTruthy();
    expect(screen.getByTestId("live-panel-block-blk-chart")).toBeTruthy();
    expect(screen.getByTestId("live-panel-block-blk-action")).toBeTruthy();
    expect(screen.getByTestId("live-panel-block-blk-todo")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("renders block reply popover cleanly when reply prompt and answer are objects", () => {
    const widget = makeLiveWidget({
      panel_spec: {
        blocks: [
          {
            body: "Daily notes",
            id: "blk-note",
            kind: "markdown_note",
            replies: [
              null,
              [],
              {
                answer: { bad: 2 },
                assistant_source: "structured",
                created_at: { bad: 3 },
                id: "r1",
                mode: "answer",
                prompt: { bad: 1 },
              },
            ],
            title: { bad: 4 },
          },
        ],
        subtitle: "Replies",
        template_kind: "custom",
        version: 1,
      } as unknown as LivePanelSpec,
    });

    render(
      providers(
        createTestTeamHubRuntime(),
        <LivePanelCard
          rooms={[]}
          routines={[]}
          skills={[]}
          tenantId="tenant-1"
          widget={widget}
        />,
      ),
    );

    fireEvent.click(screen.getByTestId("live-panel-reply-trigger-blk-note"));
    expect(screen.getByTestId("live-panel-block-reply-blk-note")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("normalizes createPinnedWidget and upsertPinnedWidgetInCache payloads before PinnedWidgetsPage renders", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const queryClient = createQueryClient();

    runtime.server
      .on("POST", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        created_at: "2026-12-20T09:00:00Z",
        desktop_pinned: false,
        html_fragment: null,
        id: "created-raw",
        owner_actor_id: "actor-1",
        size_preset: "medium",
        source_message_id: "msg-1",
        source_room_id: "room-1",
        summary_json: {
          headline: { bad: 3 },
          metrics: [null, { label: { bad: 1 }, value: { bad: 2 } }],
        },
        tenant_id: tenantId,
        title: { bad: 4 },
        updated_at: "2026-12-20T09:00:00Z",
      }))
      .on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }));

    const created = await createPinnedWidget(runtime.client, tenantId, {
      html_fragment: "<div>ok</div>",
      source_message_id: "msg-1",
      source_room_id: "room-1",
      title: "Draft",
    });
    expect(created.html_fragment).toBe("");
    expect(created.title).toBe("");

    upsertPinnedWidgetInCache(queryClient, tenantId, created);
    upsertPinnedWidgetInCache(
      queryClient,
      tenantId,
      makeWidget({
        html_fragment: { bad: 1 } as unknown as string,
        id: "direct-raw-cache",
        summary_json: {
          metrics: [{ label: { bad: 1 }, value: { bad: 2 } }],
        } as never,
        title: { bad: 2 } as unknown as string,
      }),
    );

    const cached = queryClient.getQueryData<PinnedWidgetListResponse>(
      pinnedWidgetsQueryKey(tenantId),
    );
    expect(cached?.items.map((item) => item.id)).toEqual([
      "direct-raw-cache",
      "created-raw",
    ]);
    for (const item of cached?.items ?? []) {
      expect(typeof item.html_fragment).toBe("string");
      expect(typeof item.title).toBe("string");
      for (const metric of item.summary_json?.metrics ?? []) {
        expect(typeof metric.label).toBe("string");
        expect(typeof metric.value).toBe("string");
      }
    }

    render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Pinned live cards")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("survives { toString: null } in shared panel last_refreshed_at, block.kind, and chart_type (#3688 P1-2)", async () => {
    const brokenObj = { toString: null };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", "/v0/shared-live-panels/read", () => ({
      description: "Shared panel",
      last_refreshed_at: brokenObj,
      mode: "snapshot",
      published_at: "2026-12-15T08:00:00Z",
      spec: {
        blocks: [
          {
            body: "Safe body",
            id: "b1",
            kind: brokenObj,
            title: "Unknown kind block",
          },
          {
            chart_type: brokenObj,
            id: "b2",
            kind: "chart",
            points: [{ label: "Mon", value: 5 }],
            title: "Trend",
          },
        ],
        template_kind: brokenObj,
        version: 1,
      },
      template_kind: brokenObj,
      title: "Shared Resilience",
    }));

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/s/panel/${SHARE_TOKEN}`]}>
            <Routes>
              <Route element={<SharedLivePanelPage />} path="/s/panel/:token" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Shared Resilience")).toBeTruthy();
    expect(
      screen.getByTestId("live-panel-block-b1").getAttribute("data-block-kind"),
    ).toBe("markdown_note");
    expect(
      screen
        .getByTestId("live-panel-block-b2")
        .querySelector("[data-chart-type]")
        ?.getAttribute("data-chart-type"),
    ).toBe("line");
    expect(document.body.textContent).not.toContain("Can't reach LingerX");
  });

  it("survives { toString: null } in template_kind & size_preset and rejects non-plain panel_spec/spec (#3688 P1-2 + P2/P3 #1)", async () => {
    const brokenObj = { toString: null };

    // P2/P3 #1: non-plain panel_spec / spec objects are rejected
    for (const nonPlain of [[], new Date(), "bad", 42, () => undefined]) {
      const normalizedWidget = normalizeWidget({
        id: "w-nonplain",
        panel_kind: "live_panel",
        panel_spec: nonPlain,
        size_preset: brokenObj,
        title: "NonPlain",
      });
      expect(normalizedWidget?.panel_spec).toBeUndefined();
      expect(normalizedWidget?.size_preset).toBe("medium");

      const normalizedShared = normalizeSharedPanel({
        spec: nonPlain,
        template_kind: brokenObj,
        title: "Shared",
      });
      expect(normalizedShared.spec).toEqual(
        expect.objectContaining({ blocks: [], template_kind: "custom" }),
      );
    }

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [
          makeLiveWidget({
            id: "lp-broken-tpl",
            panel_spec: {
              blocks: [],
              subtitle: "Ok",
              template_kind:
                brokenObj as unknown as LivePanelSpec["template_kind"],
              version: 1,
            },
            template_kind:
              brokenObj as unknown as PinnedWidget["template_kind"],
          }),
          makeWidget({
            id: "pw-broken-size",
            size_preset: brokenObj as unknown as PinnedWidget["size_preset"],
            title: "Size Guard",
          }),
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }));

    render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const liveCard = await screen.findByTestId("live-panel-card-lp-broken-tpl");
    expect(liveCard.getAttribute("data-template-kind")).toBe("custom");
    const tile = await screen.findByTestId("pinned-widget-card-pw-broken-size");
    expect(tile.getAttribute("data-size-preset")).toBe("medium");
  });

  it("normalizes executeLivePanelAction object message and approval_required preview without React Error #31 (#3688 P1-3)", async () => {
    const runtime = createTestTeamHubRuntime();
    const widget = makeLiveWidget({
      id: "lp-actions",
      panel_spec: {
        blocks: [
          {
            actions: [
              {
                action_kind: "refresh_panel",
                id: "act-msg",
                label: "Run status action",
                safety_level: "read_only",
              },
              {
                action_kind: "send_prompt",
                id: "act-approve",
                label: "Run approval action",
                safety_level: "requires_approval",
              },
            ],
            id: "blk-actions",
            kind: "action_bar",
            title: "Quick Actions",
          },
        ],
        template_kind: "quick_actions",
        version: 1,
      },
    });

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/actions/{actionId}/execute",
      ({ params }) => {
        if (params.actionId === "act-msg") {
          return {
            action_id: "act-msg",
            message: { bad: 1 },
            status: "succeeded",
            widget,
          };
        }
        return {
          action_id: "act-approve",
          preview: {
            action_kind: "send_prompt",
            payload_preview: { bad: 2 },
            safety_level: "requires_approval",
            target_summary: { bad: 1 },
          },
          status: "approval_required",
          widget,
        };
      },
    );

    render(
      providers(
        runtime,
        <LivePanelCard
          rooms={[]}
          routines={[]}
          skills={[]}
          tenantId="tenant-1"
          widget={widget}
        />,
      ),
    );

    const runButtons = screen.getAllByRole("button", { name: /Run/i });
    fireEvent.click(runButtons[0]!);
    await waitFor(() => expect(runButtons[0]).toBeEnabled());
    expect(document.body.textContent).not.toContain("[object Object]");

    fireEvent.click(runButtons[1]!);
    const guardrail = await screen.findByTestId(
      "live-panel-approval-guardrail-act-approve",
    );
    expect(guardrail).toBeTruthy();
    expect(guardrail).toHaveTextContent("Target: Run approval action");
    expect(guardrail).not.toHaveTextContent("Preview:");
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("hides empty approval preview container when target_summary, action label, and payload_preview are all empty or malformed (#3688 P1-3)", async () => {
    const runtime = createTestTeamHubRuntime();
    const widget = makeLiveWidget({
      id: "lp-actions-empty-preview",
      panel_spec: {
        blocks: [
          {
            actions: [
              {
                action_kind: "send_prompt",
                id: "act-empty-preview",
                label: "",
                safety_level: "requires_approval",
              },
            ],
            id: "blk-actions-empty",
            kind: "action_bar",
            title: "Quick Actions",
          },
        ],
        template_kind: "quick_actions",
        version: 1,
      },
    });

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/actions/{actionId}/execute",
      () => ({
        action_id: "act-empty-preview",
        preview: {
          action_kind: "send_prompt",
          payload_preview: { bad: 2 },
          safety_level: "requires_approval",
          target_summary: { bad: 1 },
        },
        status: "approval_required",
        widget,
      }),
    );

    render(
      providers(
        runtime,
        <LivePanelCard
          rooms={[]}
          routines={[]}
          skills={[]}
          tenantId="tenant-1"
          widget={widget}
        />,
      ),
    );

    const actionCard = screen.getByTestId(
      "live-panel-action-act-empty-preview",
    );
    fireEvent.click(within(actionCard).getByRole("button", { name: /Run/i }));
    const guardrail = await screen.findByTestId(
      "live-panel-approval-guardrail-act-empty-preview",
    );
    expect(guardrail).toBeTruthy();
    expect(
      screen.queryByTestId("live-panel-approval-preview-act-empty-preview"),
    ).toBeNull();
    expect(guardrail).not.toHaveTextContent(/Target:/i);
    expect(guardrail).not.toHaveTextContent(/Preview:/i);
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("handles malformed summary_json.briefing days, missing room_ids, and object outline items (#3688 P1-4)", async () => {
    setTearOffPreviewDelayMsForTest(0);
    const brokenObj = { toString: null };
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const brokenDaysCard = makeWidget({
      id: "pw-brief-days",
      summary_json: {
        briefing: {
          days: brokenObj as unknown as number,
          seconds: 60,
        } as never,
      },
      tenant_id: tenantId,
      title: "Broken Days Briefing",
    });
    const missingRoomsCard = makeWidget({
      id: "pw-brief-rooms",
      summary_json: {
        briefing: { days: 3, seconds: 60 } as never,
      },
      tenant_id: tenantId,
      title: "Missing Rooms Briefing",
    });
    const badOutlineCard = makeWidget({
      id: "pw-brief-outline",
      summary_json: {
        briefing: { days: 3, room_ids: ["room-1"], seconds: 60 },
      },
      tenant_id: tenantId,
      title: "Bad Outline Briefing",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [brokenDaysCard, missingRoomsCard, badOutlineCard],
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/briefing",
        () => ({
          outline: [{ bad: 1 }],
          outline_id: "out_bad",
        }),
      )
      .on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }));

    const pageView = render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Broken Days Briefing")).toBeTruthy();
    expect(screen.getByText("Missing Rooms Briefing")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
    pageView.unmount();

    const missingRoomsView = render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TearOffCard
            rooms={[]}
            source={{ tenantId, widgetId: "pw-brief-rooms" }}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Missing Rooms Briefing")).toBeTruthy();
    missingRoomsView.unmount();

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TearOffCard
            rooms={[]}
            source={{ tenantId, widgetId: "pw-brief-outline" }}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText(/No other messages in this range/i),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("guards handleToggleTodoDone via persistPendingRef and guards LivePanelShareDialog initial state with safeString (#3688 P2/P3 #2 & #3)", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchCount = 0;
    let workItemReads = 0;
    let resolvePatch!: () => void;
    const todoWidget = makeLiveWidget({
      id: "lp-todo-lock",
      panel_spec: {
        blocks: [
          {
            id: "blk-todo",
            items: [
              {
                done: false,
                id: "todo-1",
                priority: "medium",
                text: "Ship patch",
                work_item_id: "wi-1",
              },
            ],
            kind: "todo_list",
            sync_work_items: true,
            title: "Tasks",
          },
        ],
        subtitle: { toString: null } as unknown as string,
        template_kind: "daily_todo",
        version: 1,
      },
      title: { toString: null } as unknown as string,
    });

    runtime.server
      .on("PATCH", "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}", () => {
        patchCount += 1;
        return new Promise((resolve) => {
          resolvePatch = () => resolve(todoWidget);
        });
      })
      .on("GET", "/v0/work-items/{workItemId}", () => {
        workItemReads += 1;
        return { id: "wi-1", state: "resolved", version: 1 };
      })
      .on(
        "GET",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
        () => ({ items: [] }),
      );

    render(
      providers(
        runtime,
        <>
          <LivePanelCard
            rooms={[]}
            routines={[]}
            skills={[]}
            tenantId="tenant-1"
            widget={todoWidget}
          />
          <LivePanelShareDialog
            onClose={() => undefined}
            open
            tenantId="tenant-1"
            widget={todoWidget}
          />
        </>,
      ),
    );

    const checkbox = screen.getByRole("checkbox", { name: "Ship patch" });
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);
    await waitFor(() => expect(patchCount).toBe(1));
    expect(workItemReads).toBe(1);
    resolvePatch();

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("normalizes object routine.name and room.name across routines query, LivePanelCard, LivePanelCreatorDialog, and TearOffCard (#3760 P1-3)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [
        null,
        { id: null, name: "missing-id" },
        { id: "rt_bad", name: { bad: 1 } },
        { id: "rt_null", name: null },
        { id: "rt_ok", name: "Morning Brief" },
      ],
      page: { has_more: false },
    }));

    const qc = createQueryClient();
    const normalizedRoutines = await qc.fetchQuery(
      tenantRoutinesQueryOptions(runtime.client, tenantId),
    );
    expect(normalizedRoutines.items.map((r) => [r.id, r.name])).toEqual([
      ["rt_bad", ""],
      ["rt_null", ""],
      ["rt_ok", "Morning Brief"],
    ]);

    const rawMalformedRoutines = [
      null,
      { id: "rt_raw_obj", name: { bad: 1 } },
    ] as never;
    const rawMalformedRooms = [
      null,
      {
        direct_peer: { display_name: { bad: 2 } },
        id: "rm_obj",
        kind: "channel",
        name: { bad: 1 },
      },
    ] as never;

    const briefingWidget = makeWidget({
      id: "pw_briefing_obj",
      panel_kind: "briefing",
      summary_json: {
        briefing: { days: 1, room_ids: ["rm_obj"], seconds: 60 },
      },
      tenant_id: tenantId,
      title: "Morning Briefing",
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
      desktop_pinned_count: "NaN",
      items: [briefingWidget],
      max_desktop_pinned: -5,
      max_widgets: { bad: 1 },
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/briefing",
      () => ({ outline: [], outline_id: "o1" }),
    );

    const listRes = await listPinnedWidgets(runtime.client, tenantId);
    expect(listRes.max_widgets).toBe(MAX_PINNED_WIDGETS);
    expect(listRes.max_desktop_pinned).toBe(MAX_DESKTOP_PINNED_WIDGETS);
    expect(listRes.desktop_pinned_count).toBe(0);

    setTearOffPreviewDelayMsForTest(0);
    render(
      providers(
        runtime,
        <>
          <LivePanelCard
            rooms={rawMalformedRooms}
            routines={rawMalformedRoutines}
            skills={[]}
            tenantId={tenantId}
            widget={makeLiveWidget({
              bound_routine_id: "rt_raw_obj",
              tenant_id: tenantId,
            })}
          />
          <LivePanelCreatorDialog
            onClose={() => undefined}
            open
            tenantId={tenantId}
          />
          <TearOffCard
            rooms={rawMalformedRooms}
            source={{ tenantId, widgetId: "pw_briefing_obj" }}
          />
        </>,
      ),
    );

    expect(await screen.findByText("rm_obj")).toBeTruthy();
    expect(screen.getAllByText(/rt_raw_obj/).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("locks handleToggleAlwaysOnTop with a synchronous ref against same-frame duplicate desktop IPC calls (#3760 P2/P3 #5)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const widget = makeWidget({
      desktop_pinned: true,
      id: "pw_float_lock",
      tenant_id: tenantId,
      title: "Floating Card",
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
      desktop_pinned_count: 1,
      items: [widget],
      max_desktop_pinned: 3,
      max_widgets: 20,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
      items: [],
      page: { has_more: false },
    }));

    let resolveUpdate!: () => void;
    const updateSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const windowView = {
      alwaysOnTop: true,
      opacity: 1,
      sizePreset: "medium" as const,
      title: "Floating Card",
      widgetId: widget.id,
    };
    defineGlobalProperty(window, "lingerDesktop", {
      value: {
        pinnedCards: {
          close: vi.fn(async () => true),
          closeAll: vi.fn(async () => true),
          list: vi.fn(async () => ({ items: [windowView], maxWindows: 3 })),
          onChange: vi.fn(() => () => undefined),
          open: vi.fn(async () => ({ ok: true, window: windowView })),
          update: updateSpy,
        },
      },
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <MemoryRouter
              initialEntries={[`/t/${tenantId}/library/pinned-cards`]}
            >
              <Routes>
                <Route
                  element={<PinnedWidgetsPage />}
                  path="/t/:tenantId/library/pinned-cards"
                />
              </Routes>
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggle = await screen.findByLabelText("Always on top");
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    resolveUpdate();
  });
});
