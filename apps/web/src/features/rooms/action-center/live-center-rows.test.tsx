import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubNeedsYouDecisionItem,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { TenantRunningTask } from "../use-room-activity";
import { InboxWaitingWorkItemRow } from "./action-center-items";
import {
  LiveCenterDecisionCard,
  LiveCenterWorkItemRow,
} from "./live-center-rows";
import { DecisionPopoverView } from "./popover-lingerx/views/decision-view";
import { TrackingPopoverView } from "./popover-lingerx/views/tracking-view";

const timestamp = "2026-12-12T12:00:00Z";

function makeDecision(
  title: string,
  snoozed: boolean,
): TeamHubNeedsYouDecisionItem {
  return {
    card: {
      card_type: "personal_notice",
      decision_id: "decision",
      decision_owner: { display_name: "Owner", id: "owner", kind: "human" },
      intent: "decision_requested",
      kind: "runtime_permission",
      requester: { display_name: "Agent", id: "agent", kind: "agent" },
      status: "pending",
      title,
      version: 1,
    },
    created_at: timestamp,
    decision_id: "decision",
    message_id: "message",
    room_id: "room",
    room_kind: "room",
    room_member_decision_allowed: false,
    room_name: "Studio",
    snoozed,
    snoozed_until: snoozed ? timestamp : undefined,
  };
}

it("wraps the expanded presets and keeps the snoozed time outside the action buttons", () => {
  function card(snoozed: boolean) {
    return (
      <MemoryRouter>
        <LiveCenterDecisionCard
          decision={makeDecision("Confirm", snoozed)}
          locale="en"
          onInspect={vi.fn()}
          onNavigate={vi.fn()}
          onSnooze={vi.fn()}
          onUnsnooze={vi.fn()}
          roomsById={new Map()}
          tenantId="tenant"
        />
      </MemoryRouter>
    );
  }
  const { rerender } = render(card(false));
  fireEvent.click(
    screen.getByRole("button", { name: "Snooze Confirm · Studio" }),
  );
  const presets = screen.getByRole("group", { name: "Snooze" });
  expect(presets.parentElement).toHaveClass(
    "flex-wrap",
    "min-w-0",
    "max-w-full",
  );
  expect(presets.parentElement).not.toHaveClass("shrink-0");
  expect(within(presets).getByRole("button", { name: "Cancel" })).toBeVisible();
  rerender(card(true));
  const time = screen.getByText(/Snoozed until/);
  expect(time.closest("button")).toBeNull();
  const unsnooze = screen.getByRole("button", {
    name: "Unsnooze Confirm · Studio",
  });
  expect(unsnooze.parentElement).not.toContainElement(time);
});

it.each([false, true])(
  "names popover actions by decision and follow-up, with fallbacks (snoozed=%s)",
  (snoozed) => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const props = {
      nowMs: Date.parse(timestamp),
      onSnooze: vi.fn(),
      onUnsnooze: vi.fn(),
      roomsById: new Map(),
      tenantId: "tenant",
    };
    function views(title: string, content: string) {
      return (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <DecisionPopoverView
                {...props}
                decision={makeDecision(title, snoozed)}
                itemKey="decision"
              />
              <TrackingPopoverView
                {...props}
                item={{
                  content,
                  created_at: timestamp,
                  due_at: timestamp,
                  id: "follow-up",
                  kind: "todo",
                  overdue: false,
                  revision: 1,
                  snoozed,
                  source_ref: "",
                  updated_at: timestamp,
                }}
                itemKey="tracking"
                onClose={vi.fn()}
                onNavigate={vi.fn()}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
    }
    const action = snoozed ? "Unsnooze" : "Snooze";
    const check = (target: string) => {
      const button = screen.getByRole("button", {
        name: `${action} ${target}`,
      });
      expect(button.textContent).toBe(action);
    };
    const { rerender } = render(views("Confirm", "Send notes"));
    check("Confirm · Studio");
    check("Send notes");
    rerender(views("  ", "  "));
    check("Studio");
    check("follow-up");
  },
);

function createTestWorkItemEntry(
  overrides: {
    agentActor?: TeamHubActorRef;
    assignees?: Array<{
      actor: TeamHubActorRef;
      assigned_at: string;
      assigned_by: TeamHubActorRef;
    }>;
    createdBy?: TeamHubActorRef;
    group?: "in_progress" | "closed";
    id?: string;
    number?: number;
    roomId?: string;
    roomName?: string;
    runningTask?: TenantRunningTask;
    state?: "in_progress" | "resolved" | "waiting";
    taskExecutionStatus?: "running" | "waiting_for_approval" | "idle";
    title?: string;
  } = {},
) {
  const agentName = "LingerX Performance and Stability Engineer";
  const roomName =
    overrides.roomName ?? "Engineering quarterly planning and review";
  const actor = overrides.agentActor ?? {
    id: "agent",
    tenant_id: "tenant",
    kind: "agent" as const,
    display_name: agentName,
  };
  const timestamp = "2026-12-12T12:00:00Z";
  return {
    agentActor: actor,
    agentName: actor.display_name,
    entry: {
      agentActor: actor,
      decisions: [],
      group: overrides.group ?? ("in_progress" as const),
      id: overrides.id ?? "item",
      item: {
        id: overrides.id ?? "item",
        number: overrides.number ?? 1,
        state: overrides.state ?? ("in_progress" as const),
        title: overrides.title ?? "Review",
        assignees: overrides.assignees ?? [],
        updated_at: timestamp,
        created_at: timestamp,
        created_by: overrides.createdBy ?? actor,
        updated_by: actor,
        version: 1,
        kind: "task" as const,
        priority: "medium" as const,
        description: "",
        tenant_id: "tenant",
        explicit_access_grants: [],
        referenced_actors: [],
        external_links: [],
        ...(overrides.taskExecutionStatus
          ? {
              task_execution: {
                control_revision: 1,
                control_settled_revision: 1,
                desired_control: "run" as const,
                execution_revision: 1,
                execution_updated_at: timestamp,
                generation: 1,
                pending_control: false,
                status: overrides.taskExecutionStatus,
              },
            }
          : {}),
      },
      roomId: overrides.roomId,
      roomName,
      runningTask: overrides.runningTask,
      snoozed: false,
      snoozedUntil: null,
    },
    roomName,
  };
}

it.each([false, true])(
  "identifies waiting items by number and title (snoozed=%s)",
  (snoozed) => {
    render(
      <MemoryRouter>
        {[12, 13].map((number) => (
          <InboxWaitingWorkItemRow
            entry={{
              needs_approval: false,
              pending_decision_ids: [],
              snoozed,
              work_item: {
                ...createTestWorkItemEntry({ number }).entry.item,
                state: "waiting",
              },
            }}
            key={number}
            onNavigate={vi.fn()}
            onSnooze={vi.fn()}
            onUnsnooze={vi.fn()}
            tenantId="tenant"
          />
        ))}
      </MemoryRouter>,
    );
    for (const number of [12, 13]) {
      const name = `${snoozed ? "Unsnooze" : "Snooze"} #${number} · Review`;
      expect(screen.getByRole("button", { name })).toHaveAttribute(
        "aria-label",
        name,
      );
    }
  },
);

it("uses the available metadata width and exposes full Agent and Room names", () => {
  const { agentName, entry, roomName } = createTestWorkItemEntry();
  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:05:00Z")}
      onOpen={vi.fn()}
      tenantId="tenant"
    />,
  );
  for (const name of [agentName, roomName]) {
    const label = screen.getByTitle(name);
    expect(label).toHaveTextContent(name);
    expect(label).toHaveClass("min-w-0", "truncate");
    expect(label).not.toHaveClass("max-w-28");
  }
});

it("deduplicates same-agent active runs without rendering an Executing Agent pill while keeping live status and tooltip", () => {
  const coordinator: TeamHubActorRef = {
    display_name: "LingerX",
    id: "actor-coordinator",
    kind: "agent",
    tenant_id: "tenant",
  };
  const specialist: TeamHubActorRef = {
    display_name: "LingerX Performance and Stability Engineer",
    id: "actor-perf",
    kind: "agent",
    tenant_id: "tenant",
  };
  const { entry } = createTestWorkItemEntry({
    agentActor: specialist,
    assignees: [
      {
        actor: specialist,
        assigned_at: "2026-12-12T12:00:00Z",
        assigned_by: coordinator,
      },
    ],
    createdBy: coordinator,
    id: "wi-637",
    number: 637,
    roomName: specialist.display_name,
    runningTask: {
      assignee_agent_id: specialist.id,
      assignee_name: specialist.display_name,
      origin_room_id: "room-perf",
      started_at: "2026-12-12T12:00:00Z",
      status: "running",
      task_id: "rt-637",
      title: "Raise per-agent parallel task limit (10-30 configurable)",
      work_item_id: "wi-637",
    },
    taskExecutionStatus: "running",
    title: "Raise per-agent parallel task limit (10-30 configurable)",
  });

  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:04:00Z")}
      onOpen={vi.fn()}
      tenantId="tenant"
    />,
  );

  const row = screen.getByTestId("live-center-work-item-wi-637");
  // Accessible button label preserves "#number title" parity with AgentTaskSidebarPanel even with #number on Line 2.
  expect(
    within(row).getByRole("button", {
      name: /#637 Raise per-agent parallel task limit/i,
    }),
  ).toBeVisible();
  // Primary agent appears strictly once (avatar + name), never duplicated as Executing Agent pill.
  expect(
    within(row).getAllByText("LingerX Performance and Stability Engineer"),
  ).toHaveLength(1);
  expect(within(row).queryByText(/Executing Agent:/i)).toBeNull();
  expect(within(row).queryByTestId("live-center-delegation-wi-637")).toBeNull();
  expect(row.innerHTML).not.toContain("--app-mention-surface");

  // Item number sits cleanly on Line 2 metadata rail alongside agent and restrained Running badge.
  const meta = within(row).getByTestId("live-center-work-item-meta-wi-637");
  expect(within(meta).getByText("#637")).toBeVisible();
  expect(
    within(meta).getByTitle(
      "Delegated by LingerX to LingerX Performance and Stability Engineer",
    ),
  ).toBeVisible();

  const execution = within(meta).getByTestId(
    "live-center-work-item-execution-wi-637",
  );
  expect(execution).toHaveAttribute("data-live-execution", "running");
  expect(execution).toHaveTextContent("Running");
  expect(execution).toHaveAttribute(
    "title",
    "LingerX Performance and Stability Engineer is running · 4m",
  );
});

it("deduplicates same-agent identity by normalized display name when runningTask omits assignee_agent_id", () => {
  const specialist: TeamHubActorRef = {
    display_name: "LingerX CLI Engineer",
    id: "actor-cli",
    kind: "agent",
    tenant_id: "tenant",
  };
  const { entry } = createTestWorkItemEntry({
    agentActor: specialist,
    id: "wi-616",
    number: 616,
    roomName: specialist.display_name,
    runningTask: {
      assignee_agent_id: "",
      assignee_name: "  lingerx cli engineer ",
      origin_room_id: "room-cli",
      started_at: "2026-12-12T12:01:00Z",
      status: "running",
      task_id: "rt-616",
      title: "Audit latest UI-to-CLI parity gaps",
      work_item_id: "wi-616",
    },
    title: "Audit latest UI-to-CLI parity gaps",
  });

  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:05:00Z")}
      onOpen={vi.fn()}
      tenantId="tenant"
    />,
  );

  const row = screen.getByTestId("live-center-work-item-wi-616");
  expect(within(row).getAllByText("LingerX CLI Engineer")).toHaveLength(1);
  expect(within(row).queryByTestId("live-center-delegation-wi-616")).toBeNull();
  expect(
    within(row).getByTestId("live-center-work-item-execution-wi-616"),
  ).toHaveTextContent("Running");
});

it("omits the inline Running indicator on idle in-progress work items", () => {
  const { entry } = createTestWorkItemEntry({
    id: "wi-idle",
    number: 617,
    roomName: "LingerX Performance and Stability Engineer",
    title: "Research precise screenshot window selection",
  });

  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:05:00Z")}
      onOpen={vi.fn()}
      tenantId="tenant"
    />,
  );

  expect(
    screen.queryByTestId("live-center-work-item-execution-wi-idle"),
  ).toBeNull();
  expect(screen.getByText("#617")).toBeVisible();
});

it("renders a compact neutral cross-agent delegation chain when the executing Agent differs from the primary Agent", () => {
  const architect: TeamHubActorRef = {
    display_name: "LingerX Architect",
    id: "actor-arch",
    kind: "agent",
    tenant_id: "tenant",
  };
  const auditor: TeamHubActorRef = {
    display_name: "LingerX Security Auditor",
    id: "actor-sec",
    kind: "agent",
    tenant_id: "tenant",
  };
  const { entry } = createTestWorkItemEntry({
    agentActor: architect,
    assignees: [
      {
        actor: architect,
        assigned_at: "2026-12-12T12:00:00Z",
        assigned_by: architect,
      },
      {
        actor: auditor,
        assigned_at: "2026-12-12T12:01:00Z",
        assigned_by: architect,
      },
    ],
    createdBy: architect,
    id: "wi-644",
    number: 644,
    roomName: architect.display_name,
    taskExecutionStatus: "running",
    title: "Fix Skill delete Fail-Open vulnerability",
  });

  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:15:00Z")}
      onOpen={vi.fn()}
      tenantId="tenant"
    />,
  );

  const row = screen.getByTestId("live-center-work-item-wi-644");
  const chain = within(row).getByTestId("live-center-delegation-wi-644");
  expect(chain).toHaveAttribute("data-delegated-specialist", "actor-sec");
  expect(chain).toHaveAttribute(
    "title",
    "Owned by LingerX Architect · Executing Agent: LingerX Security Auditor",
  );
  expect(within(chain).getByText("LingerX Architect")).toBeVisible();
  expect(within(chain).getByText("LingerX Security Auditor")).toBeVisible();
  expect(within(chain).getByText("→")).toBeVisible();
  expect(within(chain).getByText("#644")).toBeVisible();
  expect(row.innerHTML).not.toContain("--app-mention-surface");
});

it("renders an opaque hover quick-action tray without translucent --app-hover bleed-through and handles clicks", () => {
  const onDoneItem = vi.fn();
  const onCloseItem = vi.fn();
  const onJumpToRoom = vi.fn();
  const { entry } = createTestWorkItemEntry({
    id: "wi-637",
    number: 637,
    roomId: "room-perf",
    title: "Raise per-agent parallel task limit (10-30 configurable)",
  });
  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:08:00Z")}
      onCloseItem={onCloseItem}
      onDoneItem={onDoneItem}
      onJumpToRoom={onJumpToRoom}
      onOpen={vi.fn()}
      onSnooze={vi.fn()}
      tenantId="tenant"
    />,
  );

  const row = screen.getByTestId("live-center-work-item-wi-637");
  expect(row.className).toContain("hover:bg-accent");
  expect(row.className).toContain("focus-within:bg-accent");
  expect(row.className).not.toContain("hover:bg-accent/70");

  const actions = screen.getByTestId("live-center-work-item-actions-wi-637");
  expect(actions.className).toContain("hsl(var(--town-accent))");
  expect(actions.className).not.toContain("var(--app-hover)");
  expect(actions.firstElementChild?.className).toContain("bg-popover");
  expect(within(actions).getAllByRole("button")).toHaveLength(4);

  fireEvent.click(
    within(actions).getByRole("button", {
      name: `Mark completed #637 · ${entry.item.title}`,
    }),
  );
  fireEvent.click(
    within(actions).getByRole("button", {
      name: `Close as not planned #637 · ${entry.item.title}`,
    }),
  );
  fireEvent.click(within(actions).getByRole("button", { name: /Open chat/i }));
  expect(onDoneItem).toHaveBeenCalledTimes(1);
  expect(onCloseItem).toHaveBeenCalledTimes(1);
  expect(onJumpToRoom).toHaveBeenCalledWith("room-perf", undefined);
});

it.each(["en", "zh-CN"] as const)(
  "targets same-title actions by visible number after filtering and reordering (%s)",
  async (language) => {
    const actions =
      language === "en"
        ? {
            rowActionDone: "Mark completed",
            rowActionSnooze: "Snooze",
            rowActionClose: "Close as not planned",
            snoozeTomorrow: "Tomorrow",
          }
        : zhCN.agentTaskSidebar;
    const calls = vi.fn();
    const rows = (numbers: number[]) => (
      <>
        {numbers.map((number) => (
          <LiveCenterWorkItemRow
            entry={
              createTestWorkItemEntry({ id: `internal-${number}`, number })
                .entry
            }
            key={number}
            locale={language}
            nowMs={0}
            onCloseItem={() => calls(number, "close")}
            onDoneItem={() => calls(number, "done")}
            onOpen={() => calls(number, "open")}
            onSnooze={(preset) => calls(number, preset)}
            tenantId="tenant"
          />
        ))}
      </>
    );
    try {
      await setLanguage(language);
      const view = render(rows([12, 13]));
      expect(screen.getByRole("button", { name: /#13 Review/ })).toBeEnabled();
      const button = (action: string, number: number) =>
        screen.getByRole("button", { name: `${action} #${number} · Review` });
      fireEvent.click(button(actions.rowActionDone, 13));
      view.rerender(rows([12]));
      fireEvent.click(button(actions.rowActionClose, 12));
      view.rerender(rows([]));
      view.rerender(rows([13, 12]));
      fireEvent.click(button(actions.rowActionSnooze, 13));
      fireEvent.click(
        screen.getByRole("menuitem", { name: actions.snoozeTomorrow }),
      );
      expect(calls.mock.calls).toEqual([
        [13, "done"],
        [12, "close"],
        [13, "tomorrow"],
      ]);
    } finally {
      await setLanguage("en");
    }
  },
);

it("omits the hover action overlay and keeps the timestamp visible when a closed row has no actions", () => {
  const { entry } = createTestWorkItemEntry({
    group: "closed",
    id: "wi-closed",
    state: "resolved",
  });
  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:08:00Z")}
      onOpen={vi.fn()}
      tenantId="tenant"
    />,
  );

  expect(
    screen.queryByTestId("live-center-work-item-actions-wi-closed"),
  ).toBeNull();
  const timestamp = screen.getByText("8m");
  expect(timestamp.className).not.toContain("group-hover/item:invisible");
});

it("keeps work-item quick actions touch-visible without triggering row navigation and preserves desktop hover/focus-within", () => {
  const onParentClick = vi.fn();
  const onOpen = vi.fn();
  const onResume = vi.fn();
  const onDoneItem = vi.fn();
  const onSnooze = vi.fn();
  const onCloseItem = vi.fn();
  const onJumpToRoom = vi.fn();
  const { entry } = createTestWorkItemEntry({
    id: "wi-touch-2551",
    number: 2551,
    roomId: "room-mobile",
    state: "waiting",
    title: "Touch quick-action visibility",
  });

  const wrapper = document.createElement("div");
  document.body.appendChild(wrapper);
  wrapper.addEventListener("click", onParentClick);
  try {
    render(
      <LiveCenterWorkItemRow
        entry={entry}
        locale="en-US"
        nowMs={Date.parse("2026-12-12T12:08:00Z")}
        onCloseItem={onCloseItem}
        onDoneItem={onDoneItem}
        onJumpToRoom={onJumpToRoom}
        onOpen={onOpen}
        onResume={onResume}
        onSnooze={onSnooze}
        tenantId="tenant"
      />,
      { container: wrapper.appendChild(document.createElement("div")) },
    );

    const actions = screen.getByTestId(
      "live-center-work-item-actions-wi-touch-2551",
    );
    // Desktop keeps hover and keyboard focus-within reveal.
    expect(actions).toHaveClass(
      "opacity-0",
      "pointer-events-none",
      "group-hover/item:opacity-100",
      "group-hover/item:pointer-events-auto",
      "group-focus-within/item:opacity-100",
      "group-focus-within/item:pointer-events-auto",
    );
    // Touch devices reveal the cluster inline with clickable hit targets.
    expect(actions).toHaveClass(
      "[@media(hover:none),(pointer:coarse)]:opacity-100",
      "[@media(hover:none),(pointer:coarse)]:pointer-events-auto",
      "[@media(hover:none),(pointer:coarse)]:static",
      "[@media(hover:none),(pointer:coarse)]:basis-full",
      "[@media(hover:none),(pointer:coarse)]:bg-none",
      "[@media(hover:none),(pointer:coarse)]:px-0",
    );

    const timestamp = screen.getByText("8m");
    expect(timestamp).toHaveClass(
      "group-hover/item:invisible",
      "group-focus-within/item:invisible",
      "[@media(hover:none),(pointer:coarse)]:visible!",
    );

    const buttons = within(actions).getAllByRole("button");
    expect(buttons).toHaveLength(5);
    for (const button of buttons) {
      expect(button).toHaveClass(
        "[@media(hover:none),(pointer:coarse)]:size-11",
      );
    }

    fireEvent.click(
      within(actions).getByRole("button", {
        name: "Resume #2551 · Touch quick-action visibility",
      }),
    );
    fireEvent.click(
      within(actions).getByRole("button", {
        name: "Mark completed #2551 · Touch quick-action visibility",
      }),
    );
    fireEvent.click(
      within(actions).getByRole("button", {
        name: "Snooze #2551 · Touch quick-action visibility",
      }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Tomorrow" }));
    fireEvent.click(
      within(actions).getByRole("button", {
        name: "Close as not planned #2551 · Touch quick-action visibility",
      }),
    );
    fireEvent.click(
      within(actions).getByRole("button", { name: /Open chat/i }),
    );

    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onDoneItem).toHaveBeenCalledTimes(1);
    expect(onSnooze).toHaveBeenCalledWith("tomorrow");
    expect(onCloseItem).toHaveBeenCalledTimes(1);
    expect(onJumpToRoom).toHaveBeenCalledWith("room-mobile", undefined);
    expect(onOpen).not.toHaveBeenCalled();
    expect(onParentClick).not.toHaveBeenCalled();
  } finally {
    wrapper.removeEventListener("click", onParentClick);
    wrapper.remove();
  }
});
