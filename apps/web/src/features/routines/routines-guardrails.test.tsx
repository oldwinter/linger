import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { RoutineDialog } from "@/features/rooms/task-sidebar/routine-dialog";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubRoutineRun,
} from "@/features/teamhub/teamhub-types";
import zhCnGuardrailsShard from "@/i18n/locales/lingerx/routines-guardrails.zh-CN.json";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { CreateRoutineTargetDialog } from "./create-routine-target-dialog";
import { RoutineListRow } from "./routine-list-row";
import { RoutineRunsDrawer } from "./routine-runs-drawer";
import {
  buildRoutineRoomLabels,
  classifyCreationTargetRoom,
  ineligibleCreationRooms,
  isPendingApprovalOverlapReceipt,
  isQuotaGuardReceipt,
  parseQuotaGuardDetail,
  selectableCreationRooms,
} from "./routines-model";
import { RoutinesPage } from "./routines-page";

const TENANT_ID = "tenant-guardrails";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    id,
    tenant_id: TENANT_ID,
    name: id,
    description: "",
    kind: "room",
    created_by: {
      id: "actor-owner",
      tenant_id: TENANT_ID,
      kind: "human",
      display_name: "Owner",
    },
    latest_room_seq: 1,
    read_through_room_seq: 1,
    unread_mention_count: 0,
    unread_message_count: 0,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makeScheduledRoutine(
  overrides: Partial<TeamHubRoutine> = {},
): TeamHubRoutine {
  return {
    id: "rt-guard-1",
    room_id: "room-direct-1",
    created_by_actor_id: "actor-owner",
    name: "Morning Digest",
    instruction: "Summarize key updates",
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    enabled: true,
    revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeRun(
  id: string,
  overrides: Partial<TeamHubRoutineRun> = {},
): TeamHubRoutineRun {
  return {
    id,
    tenant_id: TENANT_ID,
    room_id: "room-direct-1",
    routine_id: "rt-guard-1",
    trigger_kind: "scheduled",
    status: "succeeded",
    started_at: "2026-12-27T02:00:00Z",
    finished_at: "2026-12-27T02:00:02Z",
    created_at: "2026-12-27T02:00:00Z",
    updated_at: "2026-12-27T02:00:02Z",
    ...overrides,
  };
}

describe("Routines Guardrails (Module 1/2/3)", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it("classifies all 5 ineligible reasons 1:1 and keeps active group rooms selectable", () => {
    const activeDirect = makeRoom("dm-active", {
      kind: "direct",
      direct_peer: {
        id: "ag-1",
        tenant_id: TENANT_ID,
        kind: "agent",
        display_name: "Alice",
      },
      direct_peer_active: true,
    });
    const activeGroup = makeRoom("group-active", {
      kind: "room",
      name: "Release Ops",
    });
    const archivedRoom = makeRoom("room-arch", {
      kind: "room",
      name: "Old Sprint",
      archived_at: "2026-12-10T00:00:00Z",
    });
    const archivedAgent = makeRoom("dm-agent-arch", {
      kind: "direct",
      direct_peer: {
        id: "ag-2",
        tenant_id: TENANT_ID,
        kind: "agent",
        display_name: "Retired Bot",
      },
      direct_peer_archived: true,
    });
    const inactiveAgent = makeRoom("dm-agent-off", {
      kind: "direct",
      direct_peer: {
        id: "ag-3",
        tenant_id: TENANT_ID,
        kind: "agent",
        display_name: "Paused Bot",
      },
      direct_peer_active: false,
    });
    const leftRoom = makeRoom("room-left", {
      kind: "room",
      name: "Former Squad",
      participation: "left",
    });
    const threadRoom = makeRoom("room-thread", {
      kind: "thread",
      name: "Follow-up Thread",
    });

    expect(classifyCreationTargetRoom(activeDirect)).toEqual({
      room: activeDirect,
      eligible: true,
    });
    expect(classifyCreationTargetRoom(activeGroup)).toEqual({
      room: activeGroup,
      eligible: true,
    });
    expect(classifyCreationTargetRoom(archivedRoom).reason).toBe(
      "room_archived",
    );
    expect(classifyCreationTargetRoom(archivedAgent).reason).toBe(
      "agent_archived",
    );
    expect(classifyCreationTargetRoom(inactiveAgent).reason).toBe(
      "agent_inactive",
    );
    expect(classifyCreationTargetRoom(leftRoom).reason).toBe("left_room");
    expect(classifyCreationTargetRoom(threadRoom).reason).toBe("thread_room");

    const allRooms = [
      activeDirect,
      activeGroup,
      archivedRoom,
      archivedAgent,
      inactiveAgent,
      leftRoom,
      threadRoom,
    ];
    expect(selectableCreationRooms(allRooms).map((r) => r.id)).toEqual([
      "dm-active",
      "group-active",
    ]);
    expect(
      ineligibleCreationRooms(allRooms).map((entry) => [
        entry.room.id,
        entry.reason,
      ]),
    ).toEqual([
      ["dm-agent-off", "agent_inactive"],
      ["dm-agent-arch", "agent_archived"],
      ["room-thread", "thread_room"],
      ["room-left", "left_room"],
      ["room-arch", "room_archived"],
    ]);
  });

  it("keeps New Automation enabled when only ineligible rooms exist and opens the dialog with unavailable reasons auto-expanded", async () => {
    const runtime = createTestTeamHubRuntime();
    const archivedRoom = makeRoom("room-arch-1", {
      kind: "room",
      name: "Archived Ops",
      archived_at: "2026-12-10T00:00:00Z",
    });
    const inactiveDm = makeRoom("dm-off-1", {
      kind: "direct",
      direct_peer: {
        id: "ag-off",
        tenant_id: TENANT_ID,
        kind: "agent",
        display_name: "Paused Bot",
      },
      direct_peer_active: false,
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: [archivedRoom, inactiveDm],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${TENANT_ID}/routines`]}>
            <Routes>
              <Route element={<RoutinesPage />} path="/t/:tenantId/routines" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const button = await screen.findByTestId("global-new-routine-button");
    await waitFor(() => {
      expect(button).not.toBeDisabled();
    });

    fireEvent.click(button);
    expect(
      await screen.findByTestId("routine-target-all-ineligible-hint"),
    ).toBeInTheDocument();
    const archRow = screen.getByTestId("routine-target-ineligible-room-arch-1");
    expect(archRow).toHaveAttribute("aria-disabled", "true");
    expect(archRow).toHaveTextContent("Archived Ops");
    expect(
      screen.getByTestId("routine-target-ineligible-dm-off-1"),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("auto-expands unavailable conversations when search matches an ineligible room and disambiguates duplicate names", () => {
    const activeOps = makeRoom("ops-active", { kind: "room", name: "Ops" });
    const archivedOps = makeRoom("ops-archived", {
      kind: "room",
      name: "Ops",
      archived_at: "2026-12-01T00:00:00Z",
    });
    const allRooms = [activeOps, archivedOps];
    const roomsById = new Map(allRooms.map((r) => [r.id, r]));
    const labels = buildRoutineRoomLabels([], roomsById, undefined, allRooms);

    render(
      <CreateRoutineTargetDialog
        ineligibleRooms={[{ room: archivedOps, reason: "room_archived" }]}
        labelsById={labels}
        onClose={() => undefined}
        onSelect={() => undefined}
        rooms={[activeOps]}
      />,
    );

    // Collapsed by default when selectable targets exist.
    expect(
      screen.queryByTestId("routine-target-ineligible-ops-archived"),
    ).not.toBeInTheDocument();

    const searchInput = screen.getByTestId("routine-target-search-input");
    fireEvent.change(searchInput, { target: { value: "Archived" } });

    // Auto-expanded when search matches an ineligible room/reason.
    const row = screen.getByTestId("routine-target-ineligible-ops-archived");
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveTextContent(labels.get("ops-archived")!);
    expect(labels.get("ops-active")).not.toBe(labels.get("ops-archived"));

    // P3-2: Clicking the auto-expanded disclosure toggle must collapse and re-expand cleanly.
    const toggle = screen.getByTestId("routine-target-unavailable-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("routine-target-ineligible-ops-archived"),
    ).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByTestId("routine-target-ineligible-ops-archived"),
    ).toBeInTheDocument();

    // Collapsing again, then editing the search query resets the manual override and auto-expands.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.change(searchInput, { target: { value: "Archive" } });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByTestId("routine-target-ineligible-ops-archived"),
    ).toBeInTheDocument();
  });

  it("allows collapsing and re-expanding unavailable conversations when no selectable targets exist", () => {
    const archivedOps = makeRoom("ops-archived", {
      kind: "room",
      name: "Ops",
      archived_at: "2026-12-01T00:00:00Z",
    });
    const labels = buildRoutineRoomLabels(
      [],
      new Map([[archivedOps.id, archivedOps]]),
      undefined,
      [archivedOps],
    );

    render(
      <CreateRoutineTargetDialog
        ineligibleRooms={[{ room: archivedOps, reason: "room_archived" }]}
        labelsById={labels}
        onClose={() => undefined}
        onSelect={() => undefined}
        rooms={[]}
      />,
    );

    const toggle = screen.getByTestId("routine-target-unavailable-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByTestId("routine-target-ineligible-ops-archived"),
    ).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("routine-target-ineligible-ops-archived"),
    ).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByTestId("routine-target-ineligible-ops-archived"),
    ).toBeInTheDocument();
  });

  it("renders amber quota protection badge and approval-pause copy in zh-CN without exposing skipped_precheck", async () => {
    await setLanguage("zh-CN");
    const quotaDetail =
      "Quota guard: current usage is 92% (>=90% protection threshold); deferred automatically and will resume after reset at 2026-12-27T04:00:00Z.";
    const unrescheduledQuotaDetail =
      "Quota guard: current usage is 94% (>=90% protection threshold); skipped without auto-rescheduling (quota reset exceeds 7-day auto-defer horizon).";
    const approvalOverlapDetail =
      "Pending approval: this conversation still has a pending human confirmation.";
    const expectedQuotaBadge =
      zhCnGuardrailsShard.routinesGuardrails.quotaGuardBadge;
    const expectedSkippedQuotaBadge =
      zhCnGuardrailsShard.routinesGuardrails.quotaGuardSkippedBadge;
    const expectedNoTimeoutText =
      zhCnGuardrailsShard.routinesGuardrails.waitingApprovalNoTimeout;

    expect(isQuotaGuardReceipt(quotaDetail)).toBe(true);
    expect(parseQuotaGuardDetail(quotaDetail)).toEqual({
      usedPercent: 92,
      thresholdPercent: 90,
      resetsAt: "2026-12-27T04:00:00Z",
    });
    expect(parseQuotaGuardDetail(unrescheduledQuotaDetail)).toEqual({
      usedPercent: 94,
      thresholdPercent: 90,
      unrescheduled: true,
    });
    expect(isPendingApprovalOverlapReceipt(approvalOverlapDetail)).toBe(true);

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/routines/{routineId}/runs", () => ({
      items: [
        makeRun("run-quota", {
          status: "skipped_precheck",
          summary: quotaDetail,
        }),
        makeRun("run-quota-unrescheduled", {
          status: "skipped_precheck",
          summary: unrescheduledQuotaDetail,
        }),
        makeRun("run-approval-overlap", {
          status: "skipped_overlap",
          summary: approvalOverlapDetail,
        }),
        makeRun("run-live", {
          status: "running",
          finished_at: undefined,
        }),
      ],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const routine = makeScheduledRoutine({
      last_fire_status: "skipped_precheck",
      last_fire_detail: quotaDetail,
      last_fire_at: "2026-12-27T02:00:00Z",
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ul>
              <RoutineListRow
                context={{
                  roomId: "room-direct-1",
                  roomName: "Helper",
                  isDirect: true,
                  isArchived: false,
                }}
                deleting={false}
                nowMs={Date.parse("2026-12-27T02:05:00Z")}
                onDelete={() => undefined}
                onEdit={() => undefined}
                onOpenHistory={() => undefined}
                onRunNow={() => undefined}
                onToggle={() => undefined}
                routine={routine}
                running={false}
                showRoomBadge={false}
                tenantId={TENANT_ID}
                toggling={false}
              />
            </ul>
            <RoutineRunsDrawer
              client={runtime.client}
              onClose={() => undefined}
              routine={routine}
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const quotaRunRow = await screen.findByTestId("routine-run-row-run-quota");
    expect(quotaRunRow).toHaveTextContent(expectedQuotaBadge);
    expect(quotaRunRow).not.toHaveTextContent("skipped_precheck");
    expect(quotaRunRow).toHaveTextContent("92%");

    const unrescheduledRow = screen.getByTestId(
      "routine-run-row-run-quota-unrescheduled",
    );
    expect(unrescheduledRow).toHaveTextContent(expectedSkippedQuotaBadge);
    expect(unrescheduledRow).not.toHaveTextContent(expectedQuotaBadge);
    expect(unrescheduledRow).toHaveTextContent("94%");

    const overlapRow = screen.getByTestId(
      "routine-run-row-run-approval-overlap",
    );
    expect(overlapRow).toHaveTextContent(
      zhCnGuardrailsShard.routinesGuardrails.skippedPendingApprovalSummary,
    );

    const liveNote = screen.getByTestId(
      "routine-run-approval-pause-note-run-live",
    );
    expect(liveNote).toHaveTextContent(expectedNoTimeoutText);

    const listRow = screen.getByTestId(`global-routine-row-${routine.id}`);
    expect(listRow).toHaveTextContent(expectedQuotaBadge);
    expect(listRow).not.toHaveTextContent("skipped_precheck");
  });

  it("renders the honest threshold-agnostic quota protection note in RoutineDialog", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoutineDialog
              client={runtime.client}
              mentionOptions={[]}
              onClose={() => undefined}
              onSaved={async () => undefined}
              roomId="room-direct-1"
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const note = await screen.findByTestId("routine-quota-guard-note");
    expect(note).toHaveTextContent("quota protection");
    expect(note).toHaveTextContent("Local models");
    expect(note).not.toHaveTextContent("90%");
  });
});
