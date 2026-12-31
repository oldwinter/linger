import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LivePanelCard } from "./live-panel-card";
import { LivePanelShareDialog } from "./live-panel-share-dialog";
import { LivePanelsSidebarTab } from "./live-panels-sidebar-tab";
import type { LivePanelSpec } from "./live-panels-api";
import type { PinnedWidget } from "./pinned-widgets-api";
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
    const link = await screen.findByRole("link", { name: "Open page" });
    expect(link.getAttribute("href")).not.toBe(
      "https://example.com/s/panel/abc",
    );
    expect(link.getAttribute("rel")).toContain("noopener");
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
});
