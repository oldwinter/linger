import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ActiveGuardrailsPill } from "@/features/helpers/guardrails-lingerx/active-guardrails-pill";
import { HelperWorkspaceBar } from "@/features/helpers/helper-workspace-bar";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoutine,
  TeamHubScheduledRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoutineListRow } from "../routine-list-row";
import { QuietPatrolTracePill } from "./quiet-patrol-trace-pill";
import {
  RoutinesCalmSkeleton,
  RoutinesTabCalmSkeleton,
} from "./routines-calm-skeleton";

const TENANT_ID = "tenant-test";
const ROOM_ID = "room-helper-1";
const HUMAN_ID = "actor-owner";
const FIXED_NOW_MS = new Date(2026, 11, 20, 19, 0, 0).getTime();
const SAME_DAY_QUIET_ISO = new Date(2026, 11, 20, 18, 30, 0).toISOString();
const EARLIER_QUIET_ISO = new Date(2026, 11, 20, 17, 15, 0).toISOString();

function makeAgent(): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Release Watch",
      handle: "@release_watch",
      id: "actor-helper-1",
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    agent_management_id: "mgmt-1",
    agent_type: "general",
    configuration_revision: 3,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    description: "Quiet release watcher",
    instructions: "## Never\n- Never merge without review",
    runtime: { model: "claude-sonnet-4" },
    skill_bindings: [],
    status: "active",
    updated_at: "2026-12-20T00:00:00Z",
    visibility_scope: "sponsor",
  };
}

function makeScheduledRoutine(
  overrides: Partial<TeamHubScheduledRoutine> = {},
): TeamHubScheduledRoutine {
  return {
    cadence: {
      cron_expression: "0 9 * * 1-5",
      kind: "cron",
      timezone: "Asia/Shanghai",
    },
    created_at: "2026-12-01T00:00:00Z",
    created_by_actor_id: HUMAN_ID,
    enabled: true,
    fail_loud_on_missing_source: true,
    id: "rt-1",
    instruction: "Review open PRs and stay quiet if green.",
    last_fire_at: SAME_DAY_QUIET_ISO,
    last_fire_status: "skipped_quiet",
    last_quiet_run_at: SAME_DAY_QUIET_ISO,
    model_override: "claude-sonnet-4",
    name: "Daily PR Patrol",
    next_run_at: new Date(2026, 11, 21, 9, 0, 0).toISOString(),
    precheck_command: "gh pr list --state open",
    quiet_when_unchanged: true,
    reasoning_effort_override: "high",
    revision: 2,
    room_id: ROOM_ID,
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeModeValue(simple: boolean) {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    createRoom: vi.fn(),
    direct: true,
    explore: vi.fn(),
    inChat: true,
    invite: vi.fn(),
    markExplored: vi.fn(),
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    preview: false,
    returnToChat: vi.fn(),
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple,
  };
}

function renderWithWorkspace(
  ui: ReactNode,
  options: { readonly mode?: "simple" | "expert" | "none" } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = createTestTeamHubRuntime();
  const mode = options.mode ?? "expert";
  const wrapped =
    mode === "none" ? (
      ui
    ) : (
      <InterfaceContext.Provider
        value={makeModeValue(mode === "simple") as never}
      >
        {ui}
      </InterfaceContext.Provider>
    );

  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {wrapped}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(async () => {
  cleanup();
  await setLanguage("en");
});

describe("QuietPatrolTracePill and HelperWorkspaceBar coexistence", () => {
  it("renders side-by-side with ActiveGuardrailsPill in Simple & Expert modes, handles clicks, omits data-voice-risk, and avoids localStorage", async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const onInspect = vi.fn();
    const agent = makeAgent();
    const routines: TeamHubRoutine[] = [
      makeScheduledRoutine({
        id: "rt-1",
        last_quiet_run_at: SAME_DAY_QUIET_ISO,
        name: "Daily PR Patrol",
      }),
      makeScheduledRoutine({
        id: "rt-2",
        last_quiet_run_at: EARLIER_QUIET_ISO,
        name: "Release Tag Check",
      }),
    ];
    const helper = {
      actorId: agent.actor.id,
      archived: false,
      canArchive: true,
      canEdit: true,
      canWriteMaterials: true,
      configurationRevision: 3,
      description: "Watches release PRs",
      expectation: "Checks PRs every 30 min",
      isAnotherMe: false,
      name: "Release Watch",
      purpose: "ongoing" as const,
      roomId: ROOM_ID,
    };

    try {
      const simpleView = renderWithWorkspace(
        <HelperWorkspaceBar
          guardrailsSlot={
            <ActiveGuardrailsPill
              agent={agent}
              canEdit
              embeddedInWorkspaceBar
              knowledgeSources={[]}
              roomId={ROOM_ID}
              tenantId={TENANT_ID}
            />
          }
          helper={helper}
          onConfigureReminders={vi.fn()}
          quietTraceSlot={
            <QuietPatrolTracePill
              nowMs={FIXED_NOW_MS}
              onInspectRoutines={onInspect}
              routines={routines}
            />
          }
          routines={routines}
        />,
        { mode: "simple" },
      );

      const bar = screen.getByTestId("helper-workspace-bar");
      const quietPill = screen.getByTestId("quiet-patrol-trace-pill");
      const guardrailsPill = screen.getByTestId("active-guardrails-pill");

      expect(bar).toContainElement(quietPill);
      expect(bar).toContainElement(guardrailsPill);
      expect(quietPill).toHaveTextContent(/Quietly checked 18:30 · All clear/u);
      expect(quietPill).toHaveAttribute("data-patrol-state", "all_clear");
      expect(quietPill).not.toHaveAttribute("data-voice-risk");
      expect(
        simpleView.container.querySelector(
          '[class*="animate-pulse"], [class*="animate-ping"]',
        ),
      ).toBeNull();

      fireEvent.click(quietPill);
      expect(onInspect).toHaveBeenCalledTimes(1);
      simpleView.unmount();

      // Expert mode with multiple quiet routines displays calibrated {count} total wording.
      const expertView = renderWithWorkspace(
        <HelperWorkspaceBar
          guardrailsSlot={
            <ActiveGuardrailsPill
              agent={agent}
              canEdit
              embeddedInWorkspaceBar
              knowledgeSources={[]}
              roomId={ROOM_ID}
              tenantId={TENANT_ID}
            />
          }
          helper={helper}
          onConfigureReminders={vi.fn()}
          quietTraceSlot={
            <QuietPatrolTracePill
              nowMs={FIXED_NOW_MS}
              onInspectRoutines={onInspect}
              routines={routines}
            />
          }
          routines={routines}
        />,
        { mode: "expert" },
      );

      const expertPill = screen.getByTestId("quiet-patrol-trace-pill");
      expect(expertPill).toHaveTextContent(
        "Quiet check 18:30 \u00b7 Daily PR Patrol (2 total)",
      );
      expect(expertPill).not.toHaveAttribute("data-voice-risk");
      expertView.unmount();

      expect(getItemSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();

      // Verify zh-CN shard calibration for both Simple and Expert multi-routine text.
      await setLanguage("zh-CN");
      getItemSpy.mockClear();
      setItemSpy.mockClear();

      const zhExpert = renderWithWorkspace(
        <QuietPatrolTracePill
          nowMs={FIXED_NOW_MS}
          onInspectRoutines={onInspect}
          routines={routines}
        />,
        { mode: "expert" },
      );
      expect(screen.getByTestId("quiet-patrol-trace-pill")).toHaveTextContent(
        "\u9759\u9ed8\u5de1\u68c0 18:30 \u00b7 Daily PR Patrol \u7b49 2 \u9879",
      );
      zhExpert.unmount();

      const zhSimple = renderWithWorkspace(
        <QuietPatrolTracePill
          nowMs={FIXED_NOW_MS}
          onInspectRoutines={onInspect}
          routines={routines}
        />,
        { mode: "simple" },
      );
      expect(screen.getByTestId("quiet-patrol-trace-pill")).toHaveTextContent(
        "\u4e0a\u6b21\u9759\u9ed8\u5de1\u68c0 18:30 \u00b7 \u4e00\u5207\u6b63\u5e38",
      );
      zhSimple.unmount();

      expect(getItemSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it("renders zero DOM when no quiet run exists and switches to amber warning on failed_missing_source", () => {
    const emptyView = renderWithWorkspace(
      <QuietPatrolTracePill
        nowMs={FIXED_NOW_MS}
        onInspectRoutines={vi.fn()}
        routines={[makeScheduledRoutine({ last_quiet_run_at: undefined })]}
      />,
      { mode: "simple" },
    );
    expect(emptyView.container.firstChild).toBeNull();
    emptyView.unmount();

    renderWithWorkspace(
      <QuietPatrolTracePill
        nowMs={FIXED_NOW_MS}
        onInspectRoutines={vi.fn()}
        routines={[
          makeScheduledRoutine({
            last_fire_status: "failed_missing_source",
            last_quiet_run_at: SAME_DAY_QUIET_ISO,
          }),
        ]}
      />,
      { mode: "simple" },
    );

    const warningPill = screen.getByTestId("quiet-patrol-trace-pill");
    expect(warningPill).toHaveAttribute("data-patrol-state", "source_warning");
    expect(warningPill).toHaveTextContent("Source needs check \u00b7 18:30");
    expect(warningPill.textContent).not.toContain("All clear");
    expect(warningPill).not.toHaveAttribute("data-voice-risk");
  });
});

describe("RoutineListRow Simple vs Expert mode, voice risk markers, and RoutinesCalmSkeleton", () => {
  it("tucks technical chips into details drawer in Simple mode and shows reassuring quiet check line", () => {
    const routine = makeScheduledRoutine();
    const { container } = renderWithWorkspace(
      <ul>
        <RoutineListRow
          context={{
            isArchived: false,
            isDirect: true,
            roomId: ROOM_ID,
            roomName: "Release Watch",
          }}
          deleting={false}
          nowMs={FIXED_NOW_MS}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onOpenHistory={vi.fn()}
          onRunNow={vi.fn()}
          onToggle={vi.fn()}
          routine={routine}
          running={false}
          showRoomBadge={false}
          tenantId={TENANT_ID}
          toggling={false}
        />
      </ul>,
      { mode: "simple" },
    );

    // Technical chips hidden inline in Simple mode.
    expect(screen.queryByText("claude-sonnet-4")).toBeNull();
    expect(screen.queryByText("Precheck")).toBeNull();
    expect(screen.queryByText("Cron")).toBeNull();
    expect(screen.queryByText("Quiet")).toBeNull();

    // Calm reassuring quiet check line visible.
    const quietLine = screen.getByTestId(
      `global-routine-last-quiet-${routine.id}`,
    );
    expect(quietLine).toHaveTextContent(
      "Last quiet check 18:30 \u00b7 All clear",
    );

    // Zero pulse or ping classes on active row.
    expect(
      container.querySelector(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toBeNull();

    // Expanding details drawer reveals full technical metadata (zero info loss).
    fireEvent.click(screen.getByRole("button", { name: "Daily PR Patrol" }));
    expect(screen.getByText("claude-sonnet-4")).toBeVisible();
    expect(screen.getByText("gh pr list --state open")).toBeVisible();
    expect(screen.getByText("0 9 * * 1-5")).toBeVisible();
  });

  it("never says 'All clear' on RoutineListRow in Simple mode when last_fire_status is failed_missing_source", () => {
    const routine = makeScheduledRoutine({
      last_fire_detail: "GitHub OAuth expired",
      last_fire_status: "failed_missing_source",
    });

    renderWithWorkspace(
      <ul>
        <RoutineListRow
          context={{
            isArchived: false,
            isDirect: true,
            roomId: ROOM_ID,
            roomName: "Release Watch",
          }}
          deleting={false}
          nowMs={FIXED_NOW_MS}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onOpenHistory={vi.fn()}
          onRunNow={vi.fn()}
          onToggle={vi.fn()}
          routine={routine}
          running={false}
          showRoomBadge={false}
          tenantId={TENANT_ID}
          toggling={false}
        />
      </ul>,
      { mode: "simple" },
    );

    const quietLine = screen.getByTestId(
      `global-routine-last-quiet-${routine.id}`,
    );
    expect(quietLine.textContent).not.toContain("All clear");
  });

  it("preserves full technical chips in Expert mode and without InterfaceContext, and enforces exact data-voice-risk markers", () => {
    const routine = makeScheduledRoutine();

    for (const mode of ["expert", "none"] as const) {
      const view = renderWithWorkspace(
        <ul>
          <RoutineListRow
            context={{
              isArchived: false,
              isDirect: true,
              roomId: ROOM_ID,
              roomName: "Release Watch",
            }}
            deleting={false}
            nowMs={FIXED_NOW_MS}
            onDelete={vi.fn()}
            onEdit={vi.fn()}
            onOpenHistory={vi.fn()}
            onRunNow={vi.fn()}
            onToggle={vi.fn()}
            routine={routine}
            running={false}
            showRoomBadge={false}
            tenantId={TENANT_ID}
            toggling={false}
          />
        </ul>,
        { mode },
      );

      expect(screen.getByText("claude-sonnet-4")).toBeVisible();
      expect(screen.getByText("Precheck")).toBeVisible();
      expect(screen.getByText("Cron")).toBeVisible();
      expect(screen.getByText("Quiet")).toBeVisible();

      // Exact data-voice-risk semantics.
      const runNowBtn = screen.getByRole("button", {
        name: "Run now Daily PR Patrol",
      });
      const toggleSwitch = screen.getByRole("switch");
      const deleteBtn = screen.getByRole("button", {
        name: "Delete automation Daily PR Patrol",
      });
      const inspectBtn = screen.getByRole("button", {
        name: "Show details Daily PR Patrol",
      });
      const historyBtn = screen.getByTestId(
        `global-routine-history-${routine.id}`,
      );

      expect(runNowBtn).toHaveAttribute("data-voice-risk", "never");
      expect(toggleSwitch).toHaveAttribute("data-voice-risk", "never");
      expect(deleteBtn).toHaveAttribute("data-voice-risk", "never");
      expect(inspectBtn).not.toHaveAttribute("data-voice-risk");
      expect(historyBtn).not.toHaveAttribute("data-voice-risk");

      // Inline delete cancel carries data-voice-close="" and omits data-voice-risk.
      fireEvent.click(deleteBtn);
      const cancelBtn = screen.getByRole("button", {
        name: "Cancel Daily PR Patrol",
      });
      expect(cancelBtn).toHaveAttribute("data-voice-close", "");
      expect(cancelBtn).not.toHaveAttribute("data-voice-risk");

      view.unmount();
    }
  });

  it("hides inline event rule chips in Simple mode when collapsed and shows all event rules in expanded details", () => {
    const routine = makeScheduledRoutine({
      cadence: {
        event_rules: [
          { event: "ci_failed", source: "github", subject: "org/repo#412" },
          { event: "pr_merged", source: "github", subject: "org/repo#412" },
          { event: "issue_updated", source: "linear", project: "CORE" },
        ],
        kind: "event_listener",
        timezone: "Asia/Shanghai",
      },
      id: "rt-event-listener",
      name: "Release PR Listener",
    });

    const { container } = renderWithWorkspace(
      <ul>
        <RoutineListRow
          context={{
            isArchived: false,
            isDirect: false,
            roomId: ROOM_ID,
            roomName: "Engineering Ops",
          }}
          deleting={false}
          nowMs={FIXED_NOW_MS}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onOpenHistory={vi.fn()}
          onRunNow={vi.fn()}
          onToggle={vi.fn()}
          routine={routine}
          running={false}
          showRoomBadge={false}
          tenantId={TENANT_ID}
          toggling={false}
        />
      </ul>,
      { mode: "simple" },
    );

    // Collapsed state tucks inline event rule chips away in Simple mode.
    expect(
      screen.queryByTestId(`global-routine-event-rules-${routine.id}`),
    ).toBeNull();
    expect(container.querySelector("dl")).toBeNull();

    // Expanding details drawer displays ALL event rules in <dl> with zero info loss.
    fireEvent.click(
      screen.getByRole("button", { name: "Release PR Listener" }),
    );
    const detailsList = container.querySelector("dl");
    expect(detailsList).not.toBeNull();
    expect(detailsList?.textContent).toContain("github.ci_failed");
    expect(detailsList?.textContent).toContain("github.pr_merged");
    expect(detailsList?.textContent).toContain("linear.issue_updated");
  });

  it("renders static zero-pulse RoutinesCalmSkeleton and RoutinesTabCalmSkeleton with accessible status semantics", () => {
    const { container, rerender } = render(
      <RoutinesCalmSkeleton label="Loading automations" />,
    );

    const status = screen.getByRole("status", { name: "Loading automations" });
    expect(status).toHaveAttribute("aria-busy", "true");
    expect(
      container.querySelector(
        '[class*="animate-pulse"], [class*="animate-ping"], .town-skeleton',
      ),
    ).toBeNull();

    rerender(<RoutinesTabCalmSkeleton layout="list" />);
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(
      container.querySelector(
        '[class*="animate-pulse"], [class*="animate-ping"], .town-skeleton',
      ),
    ).toBeNull();

    rerender(<RoutinesTabCalmSkeleton layout="grid" />);
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(
      container.querySelector(
        '[class*="animate-pulse"], [class*="animate-ping"], .town-skeleton',
      ),
    ).toBeNull();
  });
});
