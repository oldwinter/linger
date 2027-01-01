import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetThemeForTest } from "@/app/theme";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import factoryZhShard from "@/i18n/locales/lingerx/work-items-factory.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import {
  DEFAULT_WORK_ITEM_VIEW_MODE,
  parseExplicitWorkItemViewMode,
  parseWorkItemViewMode,
  readStoredWorkItemViewMode,
  resolveWorkItemViewMode,
  WORK_ITEM_VIEW_MODE_STORAGE_KEY,
  workItemDashboardViewSearch,
  writeStoredWorkItemViewMode,
} from "../work-item-view-mode";
import { WorkItemsPage } from "../work-items-page";
import {
  computeHourlyMovedBuckets,
  factoryColumnForWorkItem,
  isFactoryApprovableWorkItem,
} from "./factory-model";
import {
  DEFAULT_FACTORY_PREFS,
  FACTORY_PREFS_STORAGE_KEY,
  parseFactoryPrefs,
  readFactoryPrefs,
  resolveEffectiveReducedMotion,
  writeFactoryPrefs,
} from "./factory-prefs";

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location">
      {location.pathname}
      {location.search}
    </span>
  );
}

function renderDashboard(
  runtime: TestTeamHubRuntime,
  initialEntry = "/t/tenant-northstar/dashboard",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Suspense fallback={null}>
            <Routes>
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard"
              />
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard/:workItemId"
              />
            </Routes>
            <LocationProbe />
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function makeExecution(
  status: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
): NonNullable<TeamHubWorkItem["task_execution"]> {
  return {
    control_revision: 1,
    control_settled_revision: 1,
    desired_control: "run",
    execution_revision: 1,
    execution_updated_at: new Date().toISOString(),
    generation: 1,
    pending_control: false,
    status,
  };
}

function makeItem(
  actor: TeamHubWorkItem["created_by"],
  override: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  const nowIso = new Date().toISOString();
  return {
    assignees: [],
    created_at: nowIso,
    created_by: actor,
    description: "Work item details",
    explicit_access_grants: [],
    id: "wi-1",
    kind: "issue",
    number: 1,
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Work item",
    updated_at: nowIso,
    updated_by: actor,
    version: 1,
    ...override,
  };
}

describe("work-item-view-mode factory support", () => {
  beforeEach(() => {
    globalThis.localStorage?.clear();
  });

  afterEach(() => {
    globalThis.localStorage?.clear();
  });

  it("keeps list as the default and parses factory alongside list and board", () => {
    expect(DEFAULT_WORK_ITEM_VIEW_MODE).toBe("list");
    expect(parseExplicitWorkItemViewMode("factory")).toBe("factory");
    expect(parseExplicitWorkItemViewMode("board")).toBe("board");
    expect(parseExplicitWorkItemViewMode("list")).toBe("list");
    expect(parseExplicitWorkItemViewMode("unknown")).toBeUndefined();
    expect(parseExplicitWorkItemViewMode(null)).toBeUndefined();

    expect(parseWorkItemViewMode("factory")).toBe("factory");
    expect(parseWorkItemViewMode(null)).toBe("list");
    expect(parseWorkItemViewMode("invalid")).toBe("list");
  });

  it("persists factory preference and applies URL > localStorage > list precedence", () => {
    writeStoredWorkItemViewMode("factory");
    expect(
      globalThis.localStorage.getItem(WORK_ITEM_VIEW_MODE_STORAGE_KEY),
    ).toBe("factory");
    expect(readStoredWorkItemViewMode()).toBe("factory");
    expect(resolveWorkItemViewMode(null)).toBe("factory");
    expect(resolveWorkItemViewMode("list")).toBe("list");
    expect(resolveWorkItemViewMode("board")).toBe("board");

    expect(workItemDashboardViewSearch("", "factory")).toBe("view=factory");
    expect(workItemDashboardViewSearch("room=r1", "factory")).toBe(
      "room=r1&view=factory",
    );
    expect(workItemDashboardViewSearch("view=factory", "list")).toBe("");
    expect(workItemDashboardViewSearch("", "list", { explicit: true })).toBe(
      "view=list",
    );
  });
});

describe("factory-prefs persistence and reduced-motion resolution", () => {
  beforeEach(() => {
    globalThis.localStorage?.clear();
  });

  afterEach(() => {
    globalThis.localStorage?.clear();
  });

  it("uses safe defaults and round-trips preferences in localStorage", () => {
    expect(readFactoryPrefs()).toEqual(DEFAULT_FACTORY_PREFS);
    expect(DEFAULT_FACTORY_PREFS.soundEnabled).toBe(false);
    expect(DEFAULT_FACTORY_PREFS.pauseWhenHidden).toBe(true);
    expect(DEFAULT_FACTORY_PREFS.motionOverride).toBe("system");
    expect(DEFAULT_FACTORY_PREFS.speed).toBe(1);
    expect(DEFAULT_FACTORY_PREFS.runMode).toBe("live");

    const updated = {
      ...DEFAULT_FACTORY_PREFS,
      leadThemeSwitch: false,
      motionOverride: "reduced" as const,
      pauseWhenHidden: false,
      runMode: "demo" as const,
      soundEnabled: true,
      speed: 2.5 as const,
    };
    writeFactoryPrefs(updated);
    expect(readFactoryPrefs()).toEqual(updated);

    // Corrupted JSON or invalid field types fall back safely to defaults.
    globalThis.localStorage.setItem(FACTORY_PREFS_STORAGE_KEY, "{not-json");
    expect(readFactoryPrefs()).toEqual(DEFAULT_FACTORY_PREFS);
    expect(
      parseFactoryPrefs({
        motionOverride: "turbo",
        runMode: "invalid",
        speed: 99,
      }),
    ).toEqual(DEFAULT_FACTORY_PREFS);
  });

  it("resolves reduced motion across system, full, and reduced overrides", () => {
    expect(
      resolveEffectiveReducedMotion({ motionOverride: "system" }, false),
    ).toBe(false);
    expect(
      resolveEffectiveReducedMotion({ motionOverride: "system" }, true),
    ).toBe(true);
    expect(
      resolveEffectiveReducedMotion({ motionOverride: "full" }, true),
    ).toBe(false);
    expect(
      resolveEffectiveReducedMotion({ motionOverride: "reduced" }, false),
    ).toBe(true);
  });
});

describe("factory-model mapping, approval guards, and 24h histogram", () => {
  it("maps real Work Items to the 4 Factory columns using dashboardDisplayColumnFor semantics", () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;

    expect(factoryColumnForWorkItem(makeItem(human, { state: "open" }))).toBe(
      "todo",
    );
    expect(
      factoryColumnForWorkItem(makeItem(human, { state: "in_progress" })),
    ).toBe("working");
    expect(
      factoryColumnForWorkItem(
        makeItem(human, {
          kind: "task",
          state: "in_progress",
          task_execution: makeExecution("running"),
        }),
      ),
    ).toBe("working");
    expect(
      factoryColumnForWorkItem(
        makeItem(human, {
          kind: "task",
          state: "in_progress",
          task_execution: makeExecution("waiting_for_approval"),
        }),
      ),
    ).toBe("ready");
    expect(
      factoryColumnForWorkItem(makeItem(human, { state: "waiting" })),
    ).toBe("ready");
    expect(
      factoryColumnForWorkItem(
        makeItem(human, { resolution: "completed", state: "resolved" }),
      ),
    ).toBe("shipped");
    expect(
      factoryColumnForWorkItem(
        makeItem(human, { resolution: "not_planned", state: "resolved" }),
      ),
    ).toBeNull();
  });

  it("enforces isResolvableWorkItem and blocks waiting_for_approval managed tasks from batch Approve", () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;

    const manualWaiting = makeItem(human, {
      id: "wi-wait-ok",
      state: "waiting",
    });
    const managedApproval = makeItem(human, {
      id: "wi-wait-managed",
      kind: "task",
      state: "in_progress",
      task_execution: makeExecution("waiting_for_approval"),
    });
    const archivedWaiting = makeItem(human, {
      archived_at: new Date().toISOString(),
      id: "wi-wait-archived",
      state: "waiting",
    });
    const openItem = makeItem(human, { id: "wi-open", state: "open" });

    expect(isFactoryApprovableWorkItem(manualWaiting)).toBe(true);
    expect(isFactoryApprovableWorkItem(managedApproval)).toBe(false);
    expect(isFactoryApprovableWorkItem(archivedWaiting)).toBe(false);
    expect(isFactoryApprovableWorkItem(openItem)).toBe(false);
  });

  it("buckets last-24h updates between agents and humans and skips older items", () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const agent = runtime.seed.actors.find((a) => a.kind === "agent")!;
    const now = new Date("2026-08-10T14:30:00.000Z");
    const twoHoursAgo = new Date(now.getTime() - 2 * 3_600_000).toISOString();
    const twoDaysAgo = new Date(now.getTime() - 48 * 3_600_000).toISOString();

    const buckets = computeHourlyMovedBuckets(
      [
        makeItem(human, {
          id: "wi-human",
          updated_at: twoHoursAgo,
          updated_by: human,
        }),
        makeItem(human, {
          id: "wi-agent",
          updated_at: twoHoursAgo,
          updated_by: agent,
        }),
        makeItem(human, {
          id: "wi-stale",
          updated_at: twoDaysAgo,
          updated_by: human,
        }),
      ],
      now,
    );

    const targetHour = new Date(twoHoursAgo).getHours();
    expect(buckets).toHaveLength(24);
    expect(buckets[targetHour]).toEqual({ agent: 1, you: 1 });
    const total = buckets.reduce((sum, b) => sum + b.agent + b.you, 0);
    expect(total).toBe(2);
  });
});

describe("WorkItemsPage Software Factory integration", () => {
  beforeEach(() => {
    globalThis.localStorage?.clear();
    resetThemeForTest();
    resetLanguageForTest();
  });

  afterEach(() => {
    globalThis.localStorage?.clear();
    resetThemeForTest();
    resetLanguageForTest();
  });

  it("switches into Factory view, renders real columns cleanly, and enforces approval guards on Approve N", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const agent = runtime.seed.actors.find((a) => a.id === "actor-codex")!;

    const todoItem = makeItem(human, {
      id: "wi-f-todo",
      number: 401,
      state: "open",
      title: "Draft factory guide",
    });
    const workingItem = makeItem(human, {
      assignees: [
        {
          actor: agent,
          assigned_at: new Date().toISOString(),
          assigned_by: human,
        },
      ],
      id: "wi-f-working",
      kind: "task",
      number: 402,
      state: "in_progress",
      task_execution: makeExecution("running"),
      title: "Build motion choreography",
    });
    const readyResolvable = makeItem(human, {
      id: "wi-f-ready-ok",
      number: 403,
      state: "waiting",
      title: "Ready manual item",
      version: 2,
    });
    const readyManagedApproval = makeItem(human, {
      assignees: [
        {
          actor: agent,
          assigned_at: new Date().toISOString(),
          assigned_by: human,
        },
      ],
      id: "wi-f-ready-managed",
      kind: "task",
      number: 404,
      state: "in_progress",
      task_execution: makeExecution("waiting_for_approval"),
      title: "Managed approval item",
      version: 3,
    });
    const shippedItem = makeItem(human, {
      id: "wi-f-shipped",
      number: 405,
      resolution: "completed",
      state: "resolved",
      title: "Shipped telemetry patch",
    });
    runtime.seed.workItems = [
      todoItem,
      workingItem,
      readyResolvable,
      readyManagedApproval,
      shippedItem,
    ];

    const transitionedIds: string[] = [];
    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body, params }) => {
        transitionedIds.push(params.workItemId!);
        const payload = body as {
          resolution?: TeamHubWorkItem["resolution"];
          state: TeamHubWorkItem["state"];
        };
        const current = runtime.seed.workItems.find(
          (w) => w.id === params.workItemId,
        )!;
        const updated: TeamHubWorkItem = {
          ...current,
          resolution: payload.resolution,
          state: payload.state,
          version: current.version + 1,
        };
        runtime.seed.workItems = runtime.seed.workItems.map((w) =>
          w.id === updated.id ? updated : w,
        );
        return updated;
      },
    );

    renderDashboard(runtime);

    // Default remains List view (non-breaking).
    expect(
      await screen.findByRole("table", { name: "Work Items list" }),
    ).toBeVisible();

    // Switch to Factory view via top view switcher.
    fireEvent.click(screen.getByRole("button", { name: "Factory" }));
    const factory = await screen.findByTestId("work-items-factory-view");
    expect(factory).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent("view=factory");
    expect(
      globalThis.localStorage.getItem(WORK_ITEM_VIEW_MODE_STORAGE_KEY),
    ).toBe("factory");

    // Verify all 4 real columns received their mapped cards.
    expect(
      within(screen.getByTestId("factory-col-todo")).getByText(
        "Draft factory guide",
      ),
    ).toBeVisible();
    expect(
      within(screen.getByTestId("factory-col-working")).getByText(
        "Build motion choreography",
      ),
    ).toBeVisible();
    expect(
      within(screen.getByTestId("factory-col-ready")).getByText(
        "Ready manual item",
      ),
    ).toBeVisible();
    expect(
      within(screen.getByTestId("factory-col-ready")).getByText(
        "Managed approval item",
      ),
    ).toBeVisible();
    expect(
      within(screen.getByTestId("factory-col-shipped")).getByText(
        "Shipped telemetry patch",
      ),
    ).toBeVisible();

    // Top bar keeps secondary controls tucked away (not rendered until Advanced settings opens).
    expect(
      screen.queryByTestId("factory-advanced-settings-panel"),
    ).not.toBeInTheDocument();

    // Approve button counts ONLY the 1 resolvable Ready item (never the managed waiting_for_approval task).
    const approveBtn = screen.getByTestId("factory-approve-all-btn");
    expect(approveBtn).toHaveTextContent("Approve 1");
    expect(approveBtn).toHaveAttribute("data-voice-risk", "confirm");

    fireEvent.click(approveBtn);
    await waitFor(() => expect(transitionedIds).toEqual(["wi-f-ready-ok"]));

    // Ready manual item moves to Shipped while managed approval item stays in Ready untouched.
    await waitFor(() => {
      expect(
        within(screen.getByTestId("factory-col-shipped")).getByText(
          "Ready manual item",
        ),
      ).toBeVisible();
    });
    expect(
      within(screen.getByTestId("factory-col-ready")).getByText(
        "Managed approval item",
      ),
    ).toBeVisible();
    expect(screen.getByTestId("factory-approve-all-btn")).toBeDisabled();
  });

  it("manages Advanced Settings popover persistence, reduced-motion override, theme toggle, and isolated Sandbox Demo mode", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.workItems = [];

    renderDashboard(runtime, "/t/tenant-northstar/dashboard?view=factory");
    const factory = await screen.findByTestId("work-items-factory-view");
    expect(factory).toHaveAttribute("data-mode", "live");
    expect(factory).toHaveAttribute("data-theme", "light");

    // Open Advanced settings popover.
    fireEvent.click(screen.getByTestId("factory-advanced-settings-trigger"));
    const panel = screen.getByTestId("factory-advanced-settings-panel");
    expect(panel).toBeVisible();

    // Adjust speed, sound, motion override, lead switch, and auto-pause.
    fireEvent.click(within(panel).getByRole("button", { name: "2.5×" }));
    fireEvent.click(within(panel).getByTestId("factory-setting-sound"));
    fireEvent.click(within(panel).getByRole("button", { name: "Reduced" }));
    fireEvent.click(within(panel).getByTestId("factory-setting-lead-switch"));
    fireEvent.click(within(panel).getByTestId("factory-setting-auto-pause"));

    expect(factory).toHaveAttribute("data-reduced-motion", "true");
    expect(readFactoryPrefs()).toEqual({
      leadThemeSwitch: false,
      motionOverride: "reduced",
      pauseWhenHidden: false,
      runMode: "live",
      soundEnabled: true,
      speed: 2.5,
    });

    // Switch to Sandbox demo inside Advanced settings.
    fireEvent.click(
      within(panel).getByRole("button", { name: "Sandbox demo" }),
    );
    expect(factory).toHaveAttribute("data-mode", "demo");
    expect(within(panel).getByTestId("factory-demo-controls")).toBeVisible();
    expect(screen.getByTestId("factory-crew-grid").children).toHaveLength(12);
    expect(screen.getByTestId("factory-kpi-shipped")).toHaveTextContent("18");

    // Spawn a simulated task without triggering any TeamHub write route.
    const initialTodoCount = screen
      .getByTestId("factory-col-todo")
      .querySelectorAll(".lx-card").length;
    fireEvent.click(
      within(panel).getByRole("button", { name: "Simulated task" }),
    );
    expect(
      screen.getByTestId("factory-col-todo").querySelectorAll(".lx-card")
        .length,
    ).toBe(initialTodoCount + 1);

    // Pause demo updates status pill & data-paused.
    fireEvent.click(within(panel).getByRole("button", { name: "Pause" }));
    expect(factory).toHaveAttribute("data-paused", "true");

    // Close popover with Escape.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByTestId("factory-advanced-settings-panel"),
    ).not.toBeInTheDocument();

    // Clicking the clock button switches the Town theme cleanly.
    fireEvent.click(screen.getByTestId("factory-theme-clock-btn"));
    expect(factory).toHaveAttribute("data-theme", "dark");
  });

  it("localizes Factory view and Advanced Settings cleanly in zh-CN", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    runtime.seed.workItems = [];

    renderDashboard(runtime, "/t/tenant-northstar/dashboard?view=factory");
    await screen.findByTestId("work-items-factory-view");

    const zhFactory = factoryZhShard.workItemsFactory;
    expect(
      screen.getByRole("button", { name: zhCN.workItemsView.viewFactory }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByRole("button", { name: zhFactory.advancedSettings }),
    ).toBeVisible();
    expect(screen.getByText(zhFactory.title)).toBeVisible();
  });

  it("opens the existing WorkItemPeek when clicking a Live card and surfaces errors when Approve N fails", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const readyItem = makeItem(human, {
      description: "Inspectable live work item description",
      id: "wi-f-peek",
      number: 501,
      state: "waiting",
      title: "Inspectable ready item",
    });
    runtime.seed.workItems = [readyItem];

    runtime.server.on("POST", "/v0/work-items/{workItemId}/transitions", () => {
      throw new Error("Transition conflict");
    });

    renderDashboard(runtime, "/t/tenant-northstar/dashboard?view=factory");
    await screen.findByTestId("work-items-factory-view");

    // Clicking a Live card opens WorkItemPeek with the work item's details.
    fireEvent.click(screen.getByText("Inspectable ready item"));
    expect(
      await screen.findByText("Inspectable live work item description"),
    ).toBeVisible();

    // Clicking Approve N when backend rejects surfaces an accessible alert banner.
    fireEvent.click(screen.getByTestId("factory-approve-all-btn"));
    expect(await screen.findByRole("alert")).toBeVisible();
  });
});
