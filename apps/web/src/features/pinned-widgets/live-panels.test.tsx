import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopPinnedCardsApi } from "@/app/desktop-shell";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LiveCenterLivePanelsDock } from "./live-center-live-panels-dock";
import { LivePanelBlockView } from "./live-panel-blocks";
import { LivePanelCard, LivePanelSpecView } from "./live-panel-card";
import { LivePanelFloatingHost } from "./live-panel-floating-host";
import {
  closeFloatingLivePanel,
  openFloatingLivePanel,
} from "./live-panel-floating-store";
import { LivePanelShareDialog } from "./live-panel-share-dialog";
import { LivePanelsSidebarTab } from "./live-panels-sidebar-tab";
import {
  buildSharedLivePanelUrl,
  sanitizeSharedLivePanelUrl,
  type LivePanelShare,
  type LivePanelSpec,
} from "./live-panels-api";
import type { PinnedWidget } from "./pinned-widgets-api";
import { SharedLivePanelPage } from "./shared-live-panel-page";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function makeLivePanelWidget(
  spec: LivePanelSpec,
  overrides: Partial<PinnedWidget> = {},
): PinnedWidget {
  return {
    id: "lp_1",
    tenant_id: "tenant-1",
    owner_actor_id: "actor-1",
    source_room_id: "",
    source_message_id: "",
    title: "Daily Operations Panel",
    html_fragment: "<section><h1>Daily Operations Panel</h1></section>",
    summary_json: { headline: "Active Live Panel" },
    size_preset: "medium",
    desktop_pinned: false,
    panel_kind: "live_panel",
    template_kind: spec.template_kind,
    dock_home: true,
    dock_sidebar: true,
    panel_spec: spec,
    last_refreshed_at: "2026-12-15T08:00:00Z",
    refresh_status: "succeeded",
    created_at: "2026-12-15T07:00:00Z",
    updated_at: "2026-12-15T08:00:00Z",
    ...overrides,
  };
}

afterEach(() => {
  closeFloatingLivePanel();
  delete (window as unknown as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("Live Panels & Interactive Pages (T09)", () => {
  it("supports daily to-do inline edits, assistant Work Item sync, and habit check-in streaks", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();

    const todoSpec: LivePanelSpec = {
      version: 1,
      template_kind: "daily_todo",
      subtitle: "Today's focus",
      blocks: [
        {
          id: "blk_todo",
          kind: "todo_list",
          title: "Daily Tasks",
          sync_work_items: true,
          items: [
            {
              id: "t1",
              text: "Ship Live Panels",
              done: false,
              priority: "high",
            },
          ],
        },
        {
          id: "blk_habit",
          kind: "habit_tracker",
          title: "Workout & Reading",
          habits: [
            {
              id: "h1",
              name: "Morning Run",
              unit: "sessions",
              target_per_day: 1,
              current_today: 0,
              streak_days: 4,
              best_streak: 6,
            },
          ],
        },
      ],
    };

    let currentWidget = makeLivePanelWidget(todoSpec, {
      id: "lp_todo",
      title: "My Day",
    });
    let createdWorkItemTitle = "";
    let transitionedState = "";

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [currentWidget],
        max_widgets: 20,
        max_desktop_pinned: 3,
        desktop_pinned_count: 0,
      }))
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}",
        ({ body }) => {
          const patch = body as { panel_spec?: LivePanelSpec };
          currentWidget = {
            ...currentWidget,
            panel_spec: patch.panel_spec ?? currentWidget.panel_spec,
            updated_at: "2026-12-15T08:05:00Z",
          };
          return currentWidget;
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/work-items", ({ body }) => {
        const req = body as { title: string };
        createdWorkItemTitle = req.title;
        return {
          id: "wi_synced_1",
          tenant_id: "tenant-1",
          kind: "task",
          title: req.title,
          description: "Synced from Live Panel checklist",
          state: "open",
          priority: "high",
          version: 1,
          created_at: "2026-12-15T08:05:00Z",
          updated_at: "2026-12-15T08:05:00Z",
        };
      })
      .on("GET", "/v0/work-items/{workItemId}", () => ({
        id: "wi_synced_1",
        tenant_id: "tenant-1",
        kind: "task",
        title: "Ship Live Panels",
        description: "Synced from Live Panel checklist",
        state: "open",
        priority: "high",
        version: 1,
        created_at: "2026-12-15T08:05:00Z",
        updated_at: "2026-12-15T08:05:00Z",
      }))
      .on("POST", "/v0/work-items/{workItemId}/transitions", ({ body }) => {
        transitionedState = (body as { state: string }).state;
        return {
          id: "wi_synced_1",
          tenant_id: "tenant-1",
          kind: "task",
          title: "Ship Live Panels",
          description: "Synced from Live Panel checklist",
          state: transitionedState,
          priority: "high",
          version: 2,
          created_at: "2026-12-15T08:06:00Z",
          updated_at: "2026-12-15T08:06:00Z",
        };
      });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LivePanelCard tenantId="tenant-1" widget={currentWidget} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Sync todo to Work Items
    fireEvent.click(
      screen.getByRole("button", { name: /Sync to Work Items/i }),
    );
    await waitFor(() => {
      expect(createdWorkItemTitle).toBe("Ship Live Panels");
    });

    // Re-render with updated widget (simulating TanStack Query cache subscription)
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LivePanelCard tenantId="tenant-1" widget={currentWidget} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Synced")).toBeInTheDocument();

    // Check off synced todo -> mirrors completion onto Work Item
    fireEvent.click(screen.getByRole("checkbox", { name: "Ship Live Panels" }));
    await waitFor(() => {
      expect(transitionedState).toBe("resolved");
    });

    // Habit +1 check-in -> advances streak from 4d to 5d
    fireEvent.click(screen.getByRole("button", { name: "+1 check-in" }));
    await waitFor(() => {
      const habitBlock = currentWidget.panel_spec?.blocks.find(
        (b) => b.id === "blk_habit",
      );
      expect(habitBlock?.habits?.[0]?.current_today).toBe(1);
      expect(habitBlock?.habits?.[0]?.streak_days).toBe(5);
    });
  });

  it("supports dashboard tabs, filter pills, and per-block Panel Reply revision + peak Q&A preserving sibling blocks", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();

    const dashboardSpec: LivePanelSpec = {
      version: 1,
      template_kind: "briefing_dashboard",
      blocks: [
        {
          id: "blk_kpi",
          kind: "metric_grid",
          title: "Key Signals",
          tab_key: "overview",
          filter_tags: ["ops"],
          metrics: [
            { id: "m1", label: "Active Agents", value: "4", tone: "positive" },
          ],
        },
        {
          id: "blk_chart",
          kind: "chart",
          title: "Weekly Activity",
          tab_key: "trends",
          filter_tags: ["ops"],
          chart_type: "line",
          unit: "runs",
          points: [
            { label: "Mon", value: 12 },
            { label: "Thu", value: 29 },
            { label: "Fri", value: 17 },
          ],
        },
      ],
    };

    let currentWidget = makeLivePanelWidget(dashboardSpec, {
      id: "lp_dash",
      title: "Morning Briefing",
    });

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/reply",
      ({ body }) => {
        const req = body as {
          block_id: string;
          prompt: string;
          operation?: {
            kind: string;
            chart_type?: "bar" | "line" | "area" | "table";
          };
        };
        const nextBlocks = currentWidget.panel_spec!.blocks.map((block) => {
          if (block.id !== req.block_id) return block;
          const isBar = req.operation?.kind === "set_chart_type";
          return {
            ...block,
            ...(isBar ? { chart_type: req.operation!.chart_type } : {}),
            replies: [
              ...(block.replies ?? []),
              {
                id: "rep_1",
                prompt: req.prompt,
                mode: isBar ? ("revise" as const) : ("answer" as const),
                answer: isBar
                  ? "Switched chart to bar view."
                  : "Highest point was Thu with 29 runs.",
                assistant_source: "structured_engine" as const,
                created_at: "2026-12-15T08:10:00Z",
              },
            ],
          };
        });
        currentWidget = {
          ...currentWidget,
          panel_spec: { ...currentWidget.panel_spec!, blocks: nextBlocks },
          updated_at: "2026-12-15T08:10:00Z",
        };
        return {
          widget: currentWidget,
          reply: nextBlocks
            .find((b) => b.id === req.block_id)!
            .replies!.at(-1)!,
          revised: req.operation?.kind === "set_chart_type",
        };
      },
    );

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LivePanelCard tenantId="tenant-1" widget={currentWidget} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Switch tab to "trends" -> hides KPI block, shows Chart block
    fireEvent.click(screen.getByRole("tab", { name: "trends" }));
    expect(
      screen.queryByTestId("live-panel-block-blk_kpi"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("live-panel-block-blk_chart"),
    ).toBeInTheDocument();

    // Open per-block Panel Reply on chart block and click "Switch to bar chart"
    fireEvent.click(screen.getByTestId("live-panel-reply-trigger-blk_chart"));
    fireEvent.click(
      screen.getByRole("button", { name: "Switch to bar chart" }),
    );

    await waitFor(() => {
      expect(
        currentWidget.panel_spec?.blocks.find((b) => b.id === "blk_chart")
          ?.chart_type,
      ).toBe("bar");
    });

    // Sibling KPI block remained untouched
    expect(
      currentWidget.panel_spec?.blocks.find((b) => b.id === "blk_kpi")
        ?.metrics?.[0]?.value,
    ).toBe("4");

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LivePanelCard tenantId="tenant-1" widget={currentWidget} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Switched chart to bar view.")).toBeInTheDocument();
  });

  it("enforces fail-closed approval guardrail for mutating actions and refreshes Automation-bound panels", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();

    const actionSpec: LivePanelSpec = {
      version: 1,
      template_kind: "quick_actions",
      blocks: [
        {
          id: "blk_actions",
          kind: "action_bar",
          title: "Shortcuts",
          actions: [
            {
              id: "act_prompt",
              label: "Post Status Update",
              action_kind: "send_prompt",
              safety_level: "requires_approval",
              room_id: "room-1",
              prompt: "Share daily launch status",
            },
          ],
        },
      ],
    };

    let currentWidget = makeLivePanelWidget(actionSpec, {
      id: "lp_actions",
      bound_routine_id: "rt_1",
    });
    const approvalsSeen: boolean[] = [];
    let refreshed = false;

    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/actions/{actionId}/execute",
        ({ body }) => {
          const req = body as { approved?: boolean };
          approvalsSeen.push(Boolean(req.approved));
          if (!req.approved) {
            return {
              status: "approval_required",
              widget: currentWidget,
              action_id: "act_prompt",
              preview: {
                action_kind: "send_prompt",
                safety_level: "requires_approval",
                target_summary: "Send message to Room room-1",
                payload_preview: "Share daily launch status",
              },
            };
          }
          return {
            status: "succeeded",
            widget: currentWidget,
            action_id: "act_prompt",
            message: "Message dispatched to Room.",
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/refresh",
        () => {
          refreshed = true;
          currentWidget = {
            ...currentWidget,
            last_refreshed_at: "2026-12-15T09:15:00Z",
            refresh_status: "succeeded",
          };
          return {
            widget: currentWidget,
            triggered_routine_run: true,
          };
        },
      );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LivePanelCard tenantId="tenant-1" widget={currentWidget} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Click Run -> hits guardrail first, does NOT execute until approved
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const guardrail = await screen.findByTestId(
      "live-panel-approval-guardrail-act_prompt",
    );
    expect(
      within(guardrail).getByText(/Send message to Room/),
    ).toBeInTheDocument();
    expect(approvalsSeen).toEqual([false]);

    // Click Approve & run -> re-sends with approved: true
    fireEvent.click(
      within(guardrail).getByRole("button", { name: "Approve & run" }),
    );
    await waitFor(() => {
      expect(approvalsSeen).toEqual([false, true]);
    });
    expect(
      await screen.findByText("Message dispatched to Room."),
    ).toBeInTheDocument();

    // Refresh panel triggers bound routine refresh
    fireEvent.click(screen.getByTestId("live-panel-refresh-lp_actions"));
    await waitFor(() => {
      expect(refreshed).toBe(true);
    });
  });

  it("handles Public Garden share dialog, Airgap Flight Mode disablement, and 422 secret-scan blocks", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();
    const widget = makeLivePanelWidget({
      version: 1,
      template_kind: "briefing_dashboard",
      blocks: [],
    });

    let blockSecrets = true;
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
        () => ({
          items: [],
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
        () => {
          if (blockSecrets) {
            return Response.json(
              {
                code: "GARDEN_SECRET_SCAN_BLOCKED",
                message: "Secret detected",
                findings: [
                  {
                    file: "panel.json",
                    line: 1,
                    column: 12,
                    rule: "openai_api_key",
                    severity: "critical",
                    masked_location: "blocks[0].body",
                  },
                ],
              },
              { status: 422 },
            );
          }
          return {
            share: {
              id: "sh_1",
              widget_id: widget.id,
              title: widget.title,
              description: "",
              share_token: "panel_share_123456789012345678901234567890",
              share_url: "/s/panel/panel_share_123456789012345678901234567890",
              allow_team_live_refresh: true,
              created_at: "2026-12-15T09:00:00Z",
              updated_at: "2026-12-15T09:00:00Z",
            },
          };
        },
      );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: true }}>
            <MemoryRouter>
              <LivePanelShareDialog
                onClose={() => undefined}
                open
                tenantId="tenant-1"
                widget={widget}
              />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Airgap Flight Mode notice shown and Companion publish checkbox disabled
    expect(
      screen.getByTestId("live-panel-share-airgap-notice"),
    ).toBeInTheDocument();

    // First publish hits 422 secret scan blocked
    fireEvent.click(screen.getByTestId("live-panel-share-submit"));
    const blockedAlert = await screen.findByTestId(
      "live-panel-share-secret-blocked",
    );
    expect(
      within(blockedAlert).getByText(/openai_api_key/),
    ).toBeInTheDocument();

    // After removing secret, publish succeeds and surfaces /s/panel/:token link
    blockSecrets = false;
    fireEvent.click(screen.getByTestId("live-panel-share-submit"));
    expect(
      await screen.findByTestId("live-panel-fresh-share-link"),
    ).toBeInTheDocument();
  });

  it("renders SharedLivePanelPage in frozen snapshot mode and allows Space members to switch to Live Refresh", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();
    const token = "panel_share_abcdefghijklmnopqrstuvwxyz123456";
    const requestedModes: string[] = [];

    runtime.server.on("POST", "/v0/shared-live-panels/read", ({ body }) => {
      const req = body as { mode?: "snapshot" | "live" };
      const mode = req.mode ?? "snapshot";
      requestedModes.push(mode);
      return {
        share_id: "sh_live_1",
        title: "Public Launch Metrics",
        description: "Weekly progress without credentials",
        mode,
        can_live_refresh: true,
        allow_team_live_refresh: true,
        template_kind: "briefing_dashboard",
        spec: {
          version: 1,
          template_kind: "briefing_dashboard",
          blocks: [
            {
              id: "b1",
              kind: "metric_grid",
              title: "Release Score",
              metrics: [
                {
                  id: "m1",
                  label: "Pass Rate",
                  value: mode === "live" ? "100%" : "96%",
                  tone: "positive",
                },
              ],
            },
          ],
        },
        html_snapshot: "<section>Public Launch Metrics</section>",
        published_at: "2026-12-15T08:00:00Z",
        last_refreshed_at: "2026-12-15T09:00:00Z",
      };
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/s/panel/${token}`]}>
            <Routes>
              <Route element={<SharedLivePanelPage />} path="/s/panel/:token" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Public Launch Metrics"),
    ).toBeInTheDocument();
    expect(screen.getByText("96%")).toBeInTheDocument();
    expect(
      screen.getByTestId("shared-live-panel-mode-badge"),
    ).toHaveTextContent("Read-only Public Snapshot");

    // Switch to Allow live refresh
    fireEvent.click(screen.getByRole("button", { name: "Allow live refresh" }));
    expect(await screen.findByText("100%")).toBeInTheDocument();
    expect(
      screen.getByTestId("shared-live-panel-mode-badge"),
    ).toHaveTextContent("Live Team View");
    expect(requestedModes).toEqual(["snapshot", "live"]);
  });

  it("docks persistent Live Panels in Home Action Center, Right Sidebar tab, and restores Desktop/Web floating windows", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();

    const panel = makeLivePanelWidget(
      {
        version: 1,
        template_kind: "daily_todo",
        blocks: [
          {
            id: "b_todo",
            kind: "todo_list",
            title: "Focus List",
            items: [{ id: "i1", text: "Review PR", done: false }],
          },
        ],
      },
      {
        id: "lp_docked",
        title: "Docked Todo",
        dock_home: true,
        dock_sidebar: true,
        desktop_pinned: true,
      },
    );

    const openSpy = vi.fn(async () => ({
      ok: true as const,
      card: {
        widgetId: panel.id,
        sourceRoomId: "",
        sourceMessageId: "",
        title: panel.title,
        sizePreset: "medium" as const,
        opacity: 1,
        alwaysOnTop: true,
      },
      activeCount: 1,
    }));

    const desktopApi: DesktopPinnedCardsApi = {
      list: vi.fn(async () => ({ maxWindows: 3, items: [] })),
      open: openSpy,
      update: vi.fn(async () => null),
      close: vi.fn(async () => true),
      closeAll: vi.fn(async () => 0),
      onChange: vi.fn(() => () => undefined),
    };
    (
      window as unknown as {
        lingerDesktop: { pinnedCards: DesktopPinnedCardsApi };
      }
    ).lingerDesktop = { pinnedCards: desktopApi };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [panel],
        max_widgets: 20,
        max_desktop_pinned: 3,
        desktop_pinned_count: 1,
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
        items: [],
        page: { has_more: false },
      }));

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterLivePanelsDock rooms={[]} tenantId="tenant-1" />
            <LivePanelsSidebarTab hidden={false} tenantId="tenant-1" />
            <LivePanelFloatingHost rooms={[]} tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Home dock + Right Sidebar both render the persistent panel
    const cards = await screen.findAllByTestId("live-panel-card-lp_docked");
    expect(cards.length).toBe(2);

    // Desktop floating host auto-restored desktop_pinned Live Panel on startup
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          widgetId: "lp_docked",
          sourceRoomId: "",
          sourceMessageId: "",
        }),
      );
    });

    // Opening Web floating panel renders the standalone portal window
    act(() => {
      openFloatingLivePanel("tenant-1", "lp_docked");
    });
    expect(
      await screen.findByTestId("live-panel-floating-window"),
    ).toBeInTheDocument();
  });

  it("handles null blocks/spec/filter_tags and rejects javascript: share URLs (#1486)", () => {
    const nullBlocksWidget = makeLivePanelWidget({
      version: 1,
      template_kind: "daily_todo",
      blocks: null as unknown as LivePanelSpec["blocks"],
    });
    const nullTagWidget = makeLivePanelWidget(
      {
        version: 1,
        template_kind: "daily_todo",
        blocks: [
          {
            id: "b-null-tag",
            kind: "markdown_note",
            title: "Note",
            body: "Safe note",
            filter_tags: [null as unknown as string, "ops"],
          },
        ],
      },
      { id: "lp_null_tag" },
    );

    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LivePanelCard tenantId="tenant-1" widget={nullBlocksWidget} />
            <LivePanelCard tenantId="tenant-1" widget={nullTagWidget} />
            <LivePanelSpecView spec={null} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("live-panel-card-lp_1")).toBeInTheDocument();
    expect(
      screen.getByTestId("live-panel-card-lp_null_tag"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("live-panel-readonly-spec")).toBeInTheDocument();

    expect(
      buildSharedLivePanelUrl({
        id: "sh_xss",
        share_token: "tok_safe",
        share_url: "javascript:alert('XSS-share')",
        title: "XSS",
        allow_team_live_refresh: false,
        created_at: "2026-12-15T09:00:00Z",
        updated_at: "2026-12-15T09:00:00Z",
      } as LivePanelShare),
    ).toBe("");
    expect(sanitizeSharedLivePanelUrl("javascript:alert(1)")).toBe("");
    expect(sanitizeSharedLivePanelUrl("//evil.example/x")).toBe("");
    expect(sanitizeSharedLivePanelUrl("https://garden.example/s/panel/1")).toBe(
      "",
    );
    expect(
      sanitizeSharedLivePanelUrl(`${window.location.origin}/s/panel/1`),
    ).toBe(`${window.location.origin}/s/panel/1`);
    expect(
      buildSharedLivePanelUrl({
        id: "sh_ok",
        share_token: "tok_safe",
        share_url: "",
        title: "OK",
        allow_team_live_refresh: false,
        created_at: "2026-12-15T09:00:00Z",
        updated_at: "2026-12-15T09:00:00Z",
      } as LivePanelShare),
    ).toContain("/s/panel/tok_safe");
  });

  it("locks duplicate habit check-in/refresh/share writes, ignores IME Escape in floating host, and localizes habit units in zh-CN (#1499)", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    let patchCalls = 0;
    const patchGate: { resolve?: () => void } = {};
    let shareCalls = 0;
    const shareGate: { resolve?: () => void } = {};

    const habitWidget = makeLivePanelWidget(
      {
        version: 1,
        template_kind: "habit_tracker",
        blocks: [
          {
            id: "b-habits",
            kind: "habit_tracker",
            title: "Habits",
            habits: [
              {
                best_streak: 2,
                current_today: 0,
                history: [],
                id: "h-1",
                name: "Reading",
                streak_days: 2,
                target_per_day: 1,
                unit: zhCN.livePanels.habitDefaultUnitSessions,
              },
            ],
          },
        ],
      },
      { id: "lp_habit_1499" },
    );

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [habitWidget],
      }))
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}",
        async () => {
          patchCalls += 1;
          await new Promise<void>((resolve) => {
            patchGate.resolve = resolve;
          });
          return habitWidget;
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
        () => ({ items: [] }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
        async () => {
          shareCalls += 1;
          await new Promise<void>((resolve) => {
            shareGate.resolve = resolve;
          });
          return {
            share: {
              allow_team_live_refresh: true,
              created_at: "2026-12-15T09:00:00Z",
              id: "sh_once",
              share_token: "tok_once",
              share_url: "/s/panel/tok_once",
              title: habitWidget.title,
              updated_at: "2026-12-15T09:00:00Z",
            },
          };
        },
      );

    openFloatingLivePanel("tenant-1", habitWidget.id);
    const queryClient = createQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider>
            <MemoryRouter>
              <LivePanelCard tenantId="tenant-1" widget={habitWidget} />
              <LivePanelShareDialog
                onClose={vi.fn()}
                open
                tenantId="tenant-1"
                widget={habitWidget}
              />
              <LivePanelFloatingHost tenantId="tenant-1" />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Habit default unit input in zh-CN must NOT be hardcoded English "sessions".
    const unitInput = screen.getAllByPlaceholderText(
      zhCN.livePanels.habitAddUnitPlaceholder,
    )[0] as HTMLInputElement;
    expect(unitInput.value).toBe(zhCN.livePanels.habitDefaultUnitSessions);
    expect(unitInput.value).not.toBe("sessions");

    // Same-tick double-click on +1 check-in fires only 1 PATCH (no self-409).
    const habitCard = screen.getAllByTestId("live-panel-habit-h-1")[0]!;
    const checkInBtn = within(habitCard).getByRole("button");
    fireEvent.click(checkInBtn);
    fireEvent.click(checkInBtn);
    await waitFor(() => expect(patchCalls).toBe(1));
    patchGate.resolve?.();

    // Same-tick double-click on create share fires only 1 POST /shares.
    const shareBtn = screen.getByTestId("live-panel-share-submit");
    fireEvent.click(shareBtn);
    fireEvent.click(shareBtn);
    await waitFor(() => expect(shareCalls).toBe(1));
    shareGate.resolve?.();

    // Floating host must ignore Escape during IME composition.
    expect(
      await screen.findByTestId("live-panel-floating-window"),
    ).toBeVisible();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        isComposing: true,
        key: "Escape",
      }),
    );
    expect(screen.getByTestId("live-panel-floating-window")).toBeVisible();

    closeFloatingLivePanel();
    resetLanguageForTest();
  });

  it("ignores null elements in live panel block sub-arrays and rejects backslash URLs (#1588)", () => {
    const todoBlock = {
      id: "b-todo-null",
      items: [
        null as never,
        { done: true, id: "t-1", priority: "high" as const, text: "Ship fix" },
      ],
      kind: "todo_list" as const,
      replies: [null as never],
      title: "Todo With Null",
    };
    const habitBlock = {
      habits: [
        null as never,
        {
          best_streak: 3,
          current_today: 1,
          history: [
            null as never,
            { completed: true, date: "2026-12-15", value: 1 },
          ],
          id: "h-valid",
          name: "Hydrate",
          streak_days: 3,
          target_per_day: 2,
          unit: "cups",
        },
      ],
      id: "b-habit-null",
      kind: "habit_tracker" as const,
      title: "Habits With Null",
    };
    const metricBlock = {
      id: "b-metric-null",
      kind: "metric_grid" as const,
      metrics: [
        null as never,
        {
          id: "m-valid",
          label: "Uptime",
          tone: "positive" as const,
          value: "99.9%",
        },
      ],
      title: "Metrics With Null",
    };
    const chartBlock = {
      chart_type: "bar" as const,
      id: "b-chart-null",
      kind: "chart" as const,
      points: [null as never, { label: "Mon", value: 12 }],
      title: "Chart With Null",
    };
    const actionBlock = {
      actions: [
        null as never,
        {
          action_kind: "refresh_panel" as const,
          id: "act-valid",
          label: "Refresh Now",
          safety_level: "read_only" as const,
        },
      ],
      id: "b-action-null",
      kind: "action_bar" as const,
      title: "Actions With Null",
    };

    const panelWithNullSubArrays = makeLivePanelWidget(
      {
        blocks: [
          null as never,
          todoBlock,
          habitBlock,
          metricBlock,
          chartBlock,
          actionBlock,
        ],
        template_kind: "custom",
        version: 1,
      },
      { id: "lp_null_subarrays" },
    );

    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LivePanelCard
              tenantId="tenant-1"
              widget={panelWithNullSubArrays}
            />
            <LivePanelBlockView
              actionBusyId={null}
              block={todoBlock}
              onSubmitReply={vi.fn()}
              onToggleReply={vi.fn()}
              pendingApproval={null}
              replyBusy={false}
              replyError={null}
              replyOpen
            />
            <LivePanelBlockView
              actionBusyId={null}
              block={habitBlock}
              onSubmitReply={vi.fn()}
              onToggleReply={vi.fn()}
              pendingApproval={null}
              replyBusy={false}
              replyError={null}
              replyOpen={false}
            />
            <LivePanelBlockView
              actionBusyId={null}
              block={metricBlock}
              onSubmitReply={vi.fn()}
              onToggleReply={vi.fn()}
              pendingApproval={null}
              replyBusy={false}
              replyError={null}
              replyOpen={false}
            />
            <LivePanelBlockView
              actionBusyId={null}
              block={chartBlock}
              onSubmitReply={vi.fn()}
              onToggleReply={vi.fn()}
              pendingApproval={null}
              replyBusy={false}
              replyError={null}
              replyOpen={false}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getAllByText("Ship fix").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Hydrate").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("99.9%").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Mon").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Refresh Now")).toBeVisible();

    expect(sanitizeSharedLivePanelUrl("\\\\evil.com")).toBe("");
    expect(sanitizeSharedLivePanelUrl("\\/evil.com")).toBe("");
    expect(sanitizeSharedLivePanelUrl("/\\evil.com")).toBe("");
    expect(sanitizeSharedLivePanelUrl("///evil.com")).toBe("");
    expect(sanitizeSharedLivePanelUrl("/\t/evil.com")).toBe("");
    expect(sanitizeSharedLivePanelUrl("https://good.example\\@evil.com")).toBe(
      "",
    );
    expect(sanitizeSharedLivePanelUrl("https://garden.example/s/panel/2")).toBe(
      "",
    );
    expect(sanitizeSharedLivePanelUrl("/s/panel/tok_ok")).toContain(
      "/s/panel/tok_ok",
    );
  });
});
