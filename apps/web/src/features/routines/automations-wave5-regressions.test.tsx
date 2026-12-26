// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import { peekPendingExternalPanelOpen } from "@/features/rooms/task-sidebar/panel-tab-store";
import { RemindersPanel } from "@/features/rooms/task-sidebar/reminders-panel";
import { RoutineDialog } from "@/features/rooms/task-sidebar/routine-dialog";
import { AgentTaskAutomationsSection } from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-automations-section";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { setLanguage } from "@/i18n/language";

import AutomationsLookAroundTab from "./automations-look-around-tab";
import { RoutineListRow } from "./routine-list-row";
import type { RoutineRoomContext } from "./routines-model";

const TENANT_ID = "tenant-w5";
const ROOM_ID = "room-w5";
const AGENT_ID = "actor-agent-w5";
const OWNER_ID = "actor-owner-w5";
const ACCOUNT_ID = "acc-w5";

function makeRoutine(
  overrides: Partial<TeamHubScheduledRoutine> = {},
): TeamHubScheduledRoutine {
  return {
    id: "rt-1",
    room_id: ROOM_ID,
    name: "Daily check",
    instruction: "Check CI status",
    enabled: true,
    revision: 2,
    created_by_actor_id: OWNER_ID,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    cadence: {
      kind: "daily",
      hour: 9,
      minute: 0,
      timezone: "UTC",
    },
    next_run_at: "2026-12-16T09:00:00Z",
    ...overrides,
  };
}

function wrap(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  ui: React.ReactNode,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>{ui}</TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  clearToasts();
});

describe("Wave 5 Automations & Routines regressions (#1354, #1355, #1540, #1366)", () => {
  it.each(["en", "zh-CN"] as const)(
    "targets the right Look Around helper by name even for duplicates and read-only cards (%s)",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const runtime = createTestTeamHubRuntime();
      const sample = runtime.seed.tenantAgents[0]!;
      const owner = {
        ...sample.created_by,
        id: OWNER_ID,
        display_name: "Ada",
        tenant_id: TENANT_ID,
        kind: "human" as const,
      };
      const helpers = ["b", "a", "shared", "unnamed"].map((id) => ({
        ...sample,
        actor: {
          ...sample.actor,
          id,
          display_name: id === "unnamed" ? "" : "Pilot",
          tenant_id: TENANT_ID,
        },
        created_by:
          id === "shared"
            ? { ...owner, id: "peer", display_name: "Lee" }
            : owner,
      }));
      const rooms = helpers.map(({ actor }) => ({
        ...runtime.seed.rooms[0]!,
        tenant_id: TENANT_ID,
        id: "dm-" + actor.id,
        kind: "direct" as const,
        direct_peer: actor,
      }));
      const path = "/v0/tenants/{tenantId}/agents/{agentId}/look-around";
      const calls: unknown[] = [];
      const enabled = new Set(["b"]);
      runtime.server
        .on("GET", "/v0/me", () => ({
          account: { id: ACCOUNT_ID },
          actors: [owner],
        }))
        .on("GET", path, ({ params }) => ({
          enabled: enabled.has(params.agentId!),
          focus_prompt: "Private prompt",
        }))
        .on("POST", `${path}/run`, ({ params }) => {
          calls.push(params.agentId);
          return {};
        })
        .on("PATCH", path, ({ params, body }) => {
          calls.push([params.agentId, body]);
          enabled.delete(params.agentId!);
          return { enabled: false };
        });
      wrap(
        runtime,
        <AutomationsLookAroundTab
          agents={helpers}
          rooms={rooms}
          tenantId={TENANT_ID}
        />,
      );
      const target = zh
        ? "Pilot · \u7531 Ada \u521b\u5efa\uff082\uff09"
        : "Pilot · by Ada (2)";
      const pause = zh
        ? "\u6682\u505c\u4e3b\u52a8\u5de1\u68c0"
        : "Pause Look Around sweeps";
      const enable = zh
        ? "\u542f\u7528\u4e3b\u52a8\u5de1\u68c0"
        : "Enable Look Around sweeps";
      const run = zh ? "\u7acb\u5373\u5de1\u68c0" : "Run sweep now";
      const settings = zh ? "\u5b8c\u6574\u8bbe\u7f6e" : "Full settings";
      const focus = zh ? "\u5173\u6ce8\u65b9\u5411" : "Focus guidance";
      const shared = zh ? "Pilot · \u7531 Lee \u521b\u5efa" : "Pilot · by Lee";
      const unnamed = zh ? "\u672a\u547d\u540d\u52a9\u624b" : "Unnamed helper";
      const toggle = await screen.findByRole("switch", {
        name: `${pause} ${target}`,
        checked: true,
      });
      expect(
        screen.getByRole("textbox", { name: `${focus} ${target}` }),
      ).toHaveValue("Private prompt");
      expect(
        screen.getByRole("textbox", { name: `${focus} ${shared}` }),
      ).toBeDisabled();
      expect(
        screen.getByRole("textbox", { name: `${focus} ${unnamed}` }),
      ).toBeEnabled();
      expect(screen.getAllByRole("switch")).toHaveLength(3);
      expect(
        screen.getByRole("link", { name: `${settings} ${target}` }),
      ).toHaveAttribute("href", `/t/${TENANT_ID}/rooms/dm-b/chat`);
      fireEvent.click(screen.getByRole("button", { name: `${run} ${target}` }));
      await waitFor(() => expect(calls).toEqual(["b"]));
      fireEvent.click(toggle);
      expect(
        await screen.findByRole("switch", {
          name: `${enable} ${target}`,
          checked: false,
        }),
      ).toBe(toggle);
      expect(calls).toEqual(["b", ["b", { enabled: false }]]);
    },
  );
  it("renders neutral fallback labels for unknown forward runs_in_mode and results_to_mode instead of mislabeling as current chat (#1355)", () => {
    const runtime = createTestTeamHubRuntime();
    const routine = makeRoutine({
      id: "rt-unknown-modes",
      runs_in_mode: "future_sandbox_mode" as never,
      results_to_mode: "future_webhook_sink" as never,
    });
    const context: RoutineRoomContext = {
      isArchived: false,
      isDirect: false,
      roomId: ROOM_ID,
      roomName: "Ops",
    };

    wrap(
      runtime,
      <ul>
        <RoutineListRow
          client={runtime.client}
          context={context}
          deleting={false}
          nowMs={Date.parse("2026-12-15T10:00:00Z")}
          onDelete={() => {}}
          onEdit={() => {}}
          onOpenHistory={() => {}}
          onRunNow={() => {}}
          onToggle={() => {}}
          routine={routine}
          running={false}
          showRoomBadge={false}
          tenantId={TENANT_ID}
          toggling={false}
        />
      </ul>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Daily check" }));
    expect(screen.getByText("Other (future_sandbox_mode)")).toBeVisible();
    expect(screen.getByText("Other (future_webhook_sink)")).toBeVisible();
    expect(screen.queryByText("Current chat")).toBeNull();
  });

  it("does not render orphan middle-dot separators in wrapped event-wait metadata (#1366)", () => {
    const runtime = createTestTeamHubRuntime();
    const routine = makeRoutine({
      id: "rt-wait-wrap",
      mention_actor_id: AGENT_ID,
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        run_at: "2026-12-20T08:00:00Z",
        wait_event_source: "quota_reset",
        wait_event_key: "workitem_054fa044febff96872073530e6cc49b8",
      },
    });
    const context: RoutineRoomContext = {
      isArchived: false,
      isDirect: false,
      roomId: ROOM_ID,
      roomName: "Ops",
      wakeTargetName: "Chaos Engineer",
    };

    wrap(
      runtime,
      <ul>
        <RoutineListRow
          client={runtime.client}
          context={context}
          deleting={false}
          nowMs={Date.parse("2026-12-15T10:00:00Z")}
          onDelete={() => {}}
          onEdit={() => {}}
          onOpenHistory={() => {}}
          onRunNow={() => {}}
          onToggle={() => {}}
          routine={routine}
          running={false}
          showRoomBadge={false}
          tenantId={TENANT_ID}
          toggling={false}
        />
      </ul>,
    );

    const wakeEl = screen.getByText("Wakes Chaos Engineer");
    expect(wakeEl.parentElement?.textContent).toBe("Wakes Chaos Engineer");
  });

  it("handles unknown cadence_preset, inline enable switch, single-row header, Full settings panel reveal, and double-click locks in AutomationsLookAroundTab (#1354, #1355, #1540)", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchCount = 0;
    let runCount = 0;
    let currentEnabled = false;
    let resolvePatch!: (value: unknown) => void;
    let resolveRun!: (value: unknown) => void;

    runtime.server.on("GET", "/v0/me", () => ({
      account: { id: ACCOUNT_ID, email: "owner@example.com" },
      actors: [
        {
          id: OWNER_ID,
          tenant_id: TENANT_ID,
          kind: "human",
          display_name: "Owner",
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      () => ({
        agent_id: AGENT_ID,
        tenant_id: TENANT_ID,
        enabled: currentEnabled,
        cadence_preset: "weekly_digest_future",
        interval_hours: 24,
        weekdays_only: false,
        active_hours_start: 9,
        active_hours_end: 18,
        timezone: "UTC",
        max_duration_sec: 300,
        scope_repos: [],
        scope_channels: [],
        focus_prompt: "",
        last_status: "idle",
        consecutive_failures: 0,
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      () => {
        patchCount += 1;
        return new Promise((resolve) => {
          resolvePatch = resolve;
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
      () => {
        runCount += 1;
        return new Promise((resolve) => {
          resolveRun = resolve;
        });
      },
    );

    const agents: TeamHubTenantAgent[] = [
      {
        actor: {
          id: AGENT_ID,
          tenant_id: TENANT_ID,
          kind: "agent",
          display_name: "LingerX Self Evolution Ratchet Specialist",
        },
        created_by: {
          id: OWNER_ID,
          tenant_id: TENANT_ID,
          kind: "human",
          display_name: "Owner",
        },
      } as TeamHubTenantAgent,
    ];
    const rooms: TeamHubRoomListItem[] = [
      {
        id: ROOM_ID,
        tenant_id: TENANT_ID,
        kind: "direct",
        name: "DM",
        direct_peer: agents[0]!.actor,
      } as unknown as TeamHubRoomListItem,
    ];

    wrap(
      runtime,
      <AutomationsLookAroundTab
        agents={agents}
        rooms={rooms}
        tenantId={TENANT_ID}
      />,
    );

    // #1355: unknown cadence_preset shows neutral fallback rather than "Custom interval"
    expect(
      await screen.findByText("Other (weekly_digest_future)"),
    ).toBeVisible();
    expect(screen.queryByText("Custom interval")).toBeNull();

    // #1540: single-row header uses flex-nowrap and exposes inline enable switch
    const toggle = screen.getByTestId(
      `automations-look-around-toggle-${AGENT_ID}`,
    );
    expect(toggle).toHaveAttribute("aria-checked", "false");
    toggle.click();
    toggle.click();
    await waitFor(() => expect(patchCount).toBe(1));
    currentEnabled = true;
    resolvePatch({
      agent_id: AGENT_ID,
      tenant_id: TENANT_ID,
      enabled: true,
      cadence_preset: "weekly_digest_future",
      interval_hours: 24,
      weekdays_only: false,
      active_hours_start: 9,
      active_hours_end: 18,
      timezone: "UTC",
      max_duration_sec: 300,
      scope_repos: [],
      scope_channels: [],
      focus_prompt: "",
      last_status: "idle",
      consecutive_failures: 0,
    });
    await waitFor(() =>
      expect(
        screen.getByTestId(`automations-look-around-toggle-${AGENT_ID}`),
      ).toHaveAttribute("aria-checked", "true"),
    );

    // #1354: Run sweep now double-click fires once
    const runBtn = screen.getByRole("button", {
      name: "Run sweep now LingerX Self Evolution Ratchet Specialist",
    });
    runBtn.click();
    runBtn.click();
    await waitFor(() => expect(runCount).toBe(1));
    resolveRun({});

    // #1540: Full settings triggers external reveal for agentInfo look-around sub-tab
    fireEvent.click(
      screen.getByRole("link", {
        name: "Full settings LingerX Self Evolution Ratchet Specialist",
      }),
    );
    const pending = peekPendingExternalPanelOpen({
      accountId: ACCOUNT_ID,
      roomId: ROOM_ID,
      tenantId: TENANT_ID,
    });
    expect(pending?.state.activeTabId).toBe(`agentInfo:${AGENT_ID}`);
    expect(pending?.state.tabs[`agentInfo:${AGENT_ID}`]?.agentInfoTab).toBe(
      "look-around",
    );
  });

  it("shows event-wait preview hint instead of 'Choose a time' and locks same-tick double-save in RoutineDialog (#1540, #1554, #1354)", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchCount = 0;
    let resolvePatch!: (value: TeamHubRoutine) => void;
    runtime.server.on("PATCH", "/v0/routines/{routineId}", () => {
      patchCount += 1;
      return new Promise((resolve) => {
        resolvePatch = resolve;
      });
    });

    // 1. New routine switched to Event wait does not say "Choose a time"
    const newView = wrap(
      runtime,
      <RoutineDialog
        client={runtime.client}
        mentionOptions={[]}
        onClose={() => {}}
        onSaved={async () => {}}
        roomId={ROOM_ID}
        tenantId={TENANT_ID}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: "Event wait" }));
    expect(
      screen.getByText(/Wait for GitHub · Enter a match key to preview/i),
    ).toBeVisible();
    expect(screen.queryByText("Choose a time")).toBeNull();
    newView.unmount();

    // 2. Edit dialog same-tick double submit sends only 1 PATCH
    const existing = makeRoutine({ id: "rt-edit-lock", revision: 3 });
    wrap(
      runtime,
      <RoutineDialog
        client={runtime.client}
        mentionOptions={[]}
        onClose={() => {}}
        onSaved={async () => {}}
        roomId={ROOM_ID}
        routine={existing}
        tenantId={TENANT_ID}
      />,
    );
    const saveBtn = await screen.findByRole("button", { name: "Save" });
    saveBtn.click();
    saveBtn.click();
    await waitFor(() => expect(patchCount).toBe(1));
    resolvePatch({ ...existing, revision: 4 });
  });

  it("locks same-tick toggle in AgentTaskAutomationsSection and RemindersPanel (#1354)", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchCount = 0;
    let resolvePatch!: (value: TeamHubRoutine) => void;
    const routine = makeRoutine({ id: "rt-toggle-lock", revision: 5 });

    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [routine],
    }));
    runtime.server.on("PATCH", "/v0/routines/{routineId}", () => {
      patchCount += 1;
      return new Promise((resolve) => {
        resolvePatch = resolve;
      });
    });

    const v1 = wrap(
      runtime,
      <AgentTaskAutomationsSection
        agentName="Linger"
        isDirectRoom
        mentionOptions={[]}
        nowMs={Date.parse("2026-12-15T10:00:00Z")}
        roomId={ROOM_ID}
        tenantId={TENANT_ID}
      />,
    );
    const pauseBtn = await screen.findByRole("button", {
      name: /^Pause automation:/,
    });
    pauseBtn.click();
    pauseBtn.click();
    await waitFor(() => expect(patchCount).toBe(1));
    resolvePatch({ ...routine, enabled: false, revision: 6 });
    v1.unmount();

    patchCount = 0;
    wrap(
      runtime,
      <RemindersPanel
        mentionOptions={[]}
        roomId={ROOM_ID}
        tenantId={TENANT_ID}
      />,
    );
    const switchBtn = await screen.findByRole("switch", {
      name: /^Pause automation:/,
    });
    switchBtn.click();
    switchBtn.click();
    await waitFor(() => expect(patchCount).toBe(1));
    resolvePatch({ ...routine, enabled: false, revision: 7 });
  });
});
