import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LiveStudioPage } from "./live-studio-page";
import {
  buildWhipNudgePayload,
  resolveWhipTargetRoom,
} from "./studio-whip-nudge";
import type {
  LiveStudioAgentEntry,
  LiveStudioSnapshotResponse,
  LiveStudioTimelapseResponse,
} from "./types";

function makeRoom(
  overrides: Partial<TeamHubRoomListItem> & Pick<TeamHubRoomListItem, "id">,
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-08T10:00:00Z",
    created_by: {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human",
      tenant_id: overrides.tenant_id ?? "tenant-1",
    },
    kind: "room",
    latest_room_seq: 0,
    name: "Workspace Room",
    read_through_room_seq: 0,
    tenant_id: "tenant-1",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-08T10:00:00Z",
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<LiveStudioAgentEntry> &
    Pick<LiveStudioAgentEntry, "actor_id" | "display_name" | "state">,
): LiveStudioAgentEntry {
  return {
    avatar_key: "figure:panther:3B6969",
    compacting: false,
    error_streak: 0,
    ...overrides,
  };
}

function makeWhipSnapshot(): LiveStudioSnapshotResponse {
  const futureReset = new Date(Date.now() + 20 * 60 * 1_000).toISOString();
  return {
    agents: [
      makeAgent({
        activity_label: "Implementing feature tests",
        actor_id: "actor-working",
        avatar_key: "figure:panther:3B6969",
        display_name: "Panther",
        role: "Implementer",
        room_id: "room-group-1",
        state: "working",
      }),
      makeAgent({
        actor_id: "actor-idle",
        avatar_key: "figure:polar_bear:BA4734",
        display_name: "Polar",
        role: "Researcher",
        state: "idle",
      }),
      makeAgent({
        activity_label: "Waiting for tool approval",
        actor_id: "actor-needs-you",
        avatar_key: "figure:pelican:3D618B",
        decision_id: "dec-approve-1",
        display_name: "Pelican",
        role: "Coordinator",
        room_id: "room-group-1",
        state: "needs_you",
      }),
      makeAgent({
        activity_label: "Waiting for quota reset",
        actor_id: "actor-quota",
        avatar_key: "figure:owl:3B5B63",
        display_name: "Owl",
        quota_reset_at: futureReset,
        role: "Analyst",
        state: "waiting_quota",
      }),
      makeAgent({
        activity_label: "Build step failed",
        actor_id: "actor-error",
        avatar_key: "figure:frog:4A644E",
        display_name: "Frog",
        error_streak: 2,
        role: "Runner",
        room_id: "room-ci",
        state: "error",
      }),
    ],
    generated_at: "2026-12-09T00:35:00Z",
    handoff_edges: [],
    studio_lighting: "day",
  };
}

function makeEmptyTimelapse(): LiveStudioTimelapseResponse {
  return {
    events: [],
    redacted: true,
    summary: {
      active_duration_sec: 0,
      completed_work_items: 0,
      look_around_sweeps: 0,
      merged_prs: 0,
      quota_waits: 0,
    },
    window_end: "2026-12-09T00:35:00Z",
    window_start: "2026-12-08T12:35:00Z",
  };
}

function renderStudio(runtime = createTestTeamHubRuntime()) {
  const tenantId = runtime.seed.tenant.id;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[`/t/${tenantId}/studio`]}>
          <Routes>
            <Route element={<LiveStudioPage />} path="/t/:tenantId/studio" />
            <Route
              element={<div data-testid="room-destination">Room view</div>}
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, runtime, tenantId, view };
}

describe("Live Studio Supervisor Whip resolution and payload", () => {
  const rooms: TeamHubRoomListItem[] = [
    makeRoom({ id: "room-group-1", kind: "room", name: "Main Project" }),
    makeRoom({
      archived_at: "2026-12-07T00:00:00Z",
      id: "room-archived",
      kind: "room",
      name: "Old Room",
    }),
    makeRoom({
      direct_peer: {
        display_name: "Panther",
        id: "actor-working",
        kind: "agent",
        tenant_id: "tenant-1",
      },
      id: "room-dm-panther",
      kind: "direct",
      name: "Panther",
    }),
    makeRoom({
      direct_peer: {
        display_name: "Polar",
        id: "actor-idle",
        kind: "agent",
        tenant_id: "tenant-1",
      },
      id: "room-dm-polar",
      kind: "direct",
      name: "Polar",
    }),
    makeRoom({
      archived_at: "2026-12-07T00:00:00Z",
      direct_peer: {
        display_name: "ArchivedAgent",
        id: "actor-archived",
        kind: "agent",
        tenant_id: "tenant-1",
      },
      id: "room-dm-archived",
      kind: "direct",
      name: "ArchivedAgent",
    }),
  ];

  it("steers working agents in their active room and falls back to Direct Room when room is archived", () => {
    const workingInGroup = resolveWhipTargetRoom(
      makeAgent({
        actor_id: "actor-working",
        display_name: "Panther",
        room_id: "room-group-1",
        state: "working",
      }),
      rooms,
    );
    expect(workingInGroup).toEqual({
      deliveryMode: "steer",
      intent: "steer",
      isDirect: false,
      kind: "ready",
      roomId: "room-group-1",
    });

    const workingInArchivedRoom = resolveWhipTargetRoom(
      makeAgent({
        actor_id: "actor-working",
        display_name: "Panther",
        room_id: "room-archived",
        state: "working",
      }),
      rooms,
    );
    expect(workingInArchivedRoom).toEqual({
      deliveryMode: "steer",
      intent: "steer",
      isDirect: true,
      kind: "ready",
      roomId: "room-dm-panther",
    });
  });

  it("wakes idle and done agents only via their non-archived Direct Room", () => {
    const idleWithDm = resolveWhipTargetRoom(
      makeAgent({
        actor_id: "actor-idle",
        display_name: "Polar",
        room_id: "room-group-1",
        state: "idle",
      }),
      rooms,
    );
    expect(idleWithDm).toEqual({
      intent: "wake",
      isDirect: true,
      kind: "ready",
      roomId: "room-dm-polar",
    });

    const idleArchivedDm = resolveWhipTargetRoom(
      makeAgent({
        actor_id: "actor-archived",
        display_name: "ArchivedAgent",
        state: "idle",
      }),
      rooms,
    );
    expect(idleArchivedDm).toEqual({ kind: "no_room" });
  });

  it("never spams Rooms for needs_you or waiting_quota agents", () => {
    expect(
      resolveWhipTargetRoom(
        makeAgent({
          actor_id: "actor-needs-you",
          display_name: "Pelican",
          room_id: "room-group-1",
          state: "needs_you",
        }),
        rooms,
      ),
    ).toEqual({ kind: "blocked_needs_you" });

    expect(
      resolveWhipTargetRoom(
        makeAgent({
          actor_id: "actor-quota",
          display_name: "Owl",
          state: "waiting_quota",
        }),
        rooms,
      ),
    ).toEqual({ kind: "blocked_quota" });
  });

  it("adds @mention in group Rooms and omits mention in Direct Rooms", () => {
    const groupPayload = buildWhipNudgePayload(
      makeAgent({
        actor_id: "actor-working",
        display_name: "Panther",
        state: "working",
      }),
      {
        deliveryMode: "steer",
        intent: "steer",
        isDirect: false,
        kind: "ready",
        roomId: "room-group-1",
      },
      "tenant-1",
      translate,
    );
    expect(groupPayload.deliveryMode).toBe("steer");
    expect(groupPayload.body).toMatch(/^@Panther /);
    expect(groupPayload.mentions).toHaveLength(1);
    expect(groupPayload.mentions[0]?.id).toBe("actor-working");

    const directPayload = buildWhipNudgePayload(
      makeAgent({
        actor_id: "actor-idle",
        display_name: "Polar",
        state: "idle",
      }),
      {
        intent: "wake",
        isDirect: true,
        kind: "ready",
        roomId: "room-dm-polar",
      },
      "tenant-1",
      translate,
    );
    expect(directPayload.deliveryMode).toBeUndefined();
    expect(directPayload.mentions).toEqual([]);
    expect(directPayload.body).not.toContain("@Polar");
  });
});

describe("Live Studio Supervisor Whip UI & real nudge integration", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupRuntimeWithRooms() {
    const runtime = createTestTeamHubRuntime();
    const sentMessages: Array<{
      body: { delivery_mode?: string; raw_message?: string };
      roomId: string;
    }> = [];

    const rooms: TeamHubRoomListItem[] = [
      makeRoom({
        id: "room-group-1",
        kind: "room",
        name: "Launch War Room",
        tenant_id: runtime.seed.tenant.id,
      }),
      makeRoom({
        direct_peer: {
          display_name: "Polar",
          id: "actor-idle",
          kind: "agent",
          tenant_id: runtime.seed.tenant.id,
        },
        id: "room-dm-polar",
        kind: "direct",
        name: "Polar",
        tenant_id: runtime.seed.tenant.id,
      }),
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeWhipSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () =>
        makeEmptyTimelapse(),
      )
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: rooms,
        page: { has_more: false },
      }))
      .on("POST", "/v0/rooms/{roomId}/messages", (req) => {
        const parsed = (req.body ?? {}) as {
          delivery_mode?: string;
          raw_message?: string;
        };
        sentMessages.push({
          body: parsed,
          roomId: req.params.roomId ?? "",
        });
        return {
          body: parsed.raw_message ?? "",
          created_at: "2026-12-09T00:36:00Z",
          id: `msg-whip-${sentMessages.length}`,
          room_id: req.params.roomId ?? "",
          sender: {
            display_name: "Jenny Bin",
            id: "actor-jenny",
            kind: "human",
            tenant_id: runtime.seed.tenant.id,
          },
          sequence: sentMessages.length,
        };
      });

    return { runtime, sentMessages };
  }

  it("toggles Whip Mode, cracks a working Agent with real Steer, enforces 60s anti-spam cooldown with combo overdrive, and exits on Escape", async () => {
    const { runtime, sentMessages } = setupRuntimeWithRooms();
    renderStudio(runtime);

    const floor = await screen.findByTestId("live-studio-floor");
    const toggleBtn = screen.getByTestId("studio-whip-mode-toggle");
    const soundBtn = screen.getByTestId("studio-whip-sound-toggle");

    // Voice safety markers must lock whip controls to never
    expect(toggleBtn).toHaveAttribute("data-voice-risk", "never");
    expect(soundBtn).toHaveAttribute("data-voice-risk", "never");
    expect(floor).toHaveAttribute("data-whip-mode", "false");

    // Pick up whip
    fireEvent.click(toggleBtn);
    expect(floor).toHaveAttribute("data-whip-mode", "true");
    expect(screen.getByTestId("studio-whip-mode-hint")).toBeVisible();
    expect(toggleBtn).toHaveAttribute("aria-pressed", "true");

    const workingDesk = screen.getByTestId("studio-desk-actor-working");
    expect(workingDesk).toHaveAttribute("data-voice-risk", "never");

    // First crack -> visual FX + real Steer POST
    fireEvent.click(workingDesk);

    expect(screen.getByTestId("studio-whip-crack-fx")).toBeVisible();
    expect(screen.getByTestId("studio-overdrive-badge")).toHaveTextContent(
      /Turbo/,
    );
    expect(
      screen.getByTestId("studio-whip-bubble-actor-working"),
    ).toHaveTextContent(/high gear/i);
    expect(screen.queryByTestId("live-studio-approval-drawer")).toBeNull();

    await waitFor(() => {
      expect(sentMessages).toHaveLength(1);
    });
    expect(sentMessages[0]?.roomId).toBe("room-group-1");
    expect(sentMessages[0]?.body.delivery_mode).toBe("steer");
    expect(sentMessages[0]?.body.raw_message ?? "").toContain("@Panther");

    await waitFor(() => {
      expect(
        screen.getByTestId("studio-whip-delivery-badge"),
      ).toHaveTextContent("Steer sent");
    });

    // Rapid second & third cracks within 60s -> combo overdrive FX, ZERO extra backend messages!
    fireEvent.click(workingDesk);
    expect(screen.getByTestId("studio-overdrive-badge")).toHaveTextContent(
      "Turbo ×2",
    );
    expect(
      screen.getByTestId("studio-whip-bubble-actor-working"),
    ).toHaveTextContent(/fast as I can/i);

    fireEvent.click(workingDesk);
    expect(screen.getByTestId("studio-overdrive-badge")).toHaveTextContent(
      "Turbo ×3",
    );
    expect(
      screen.getByTestId("studio-whip-bubble-actor-working"),
    ).toHaveTextContent(/Overdrive ×3/i);
    expect(sentMessages).toHaveLength(1);

    // Escape puts the whip down cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    expect(floor).toHaveAttribute("data-whip-mode", "false");
    expect(screen.queryByTestId("studio-whip-mode-hint")).toBeNull();
  });

  it("supports normal-mode sibling quick-whip button without nested <button> and wakes idle Agents in their Direct Room", async () => {
    const { runtime, sentMessages } = setupRuntimeWithRooms();
    renderStudio(runtime);

    const idleDesk = await screen.findByTestId("studio-desk-actor-idle");
    const quickWhipBtn = screen.getByTestId("studio-desk-whip-actor-idle");

    // Strict HTML validity: sibling quick-whip button must NEVER be nested inside the desk <button>
    expect(idleDesk.contains(quickWhipBtn)).toBe(false);
    expect(quickWhipBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(quickWhipBtn);

    // Does not open drawer; wakes Polar via Direct Room
    expect(screen.queryByTestId("live-studio-approval-drawer")).toBeNull();
    expect(
      screen.getByTestId("studio-whip-bubble-actor-idle"),
    ).toHaveTextContent(/Wide awake/i);

    await waitFor(() => {
      expect(sentMessages).toHaveLength(1);
    });
    expect(sentMessages[0]?.roomId).toBe("room-dm-polar");
    expect(sentMessages[0]?.body.delivery_mode).toBeUndefined();

    await waitFor(() => {
      expect(
        screen.getByTestId("studio-whip-delivery-badge"),
      ).toHaveTextContent("Woken up");
    });
  });

  it("opens the approval drawer without spamming Rooms for needs_you and reminds gently for waiting_quota", async () => {
    const { runtime, sentMessages } = setupRuntimeWithRooms();
    renderStudio(runtime);

    await screen.findByTestId("studio-desk-actor-needs-you");

    // Crack quick-whip on waiting_quota -> zero POST + playful quota reminder
    fireEvent.click(screen.getByTestId("studio-desk-whip-actor-quota"));
    expect(
      screen.getByTestId("studio-whip-bubble-actor-quota"),
    ).toHaveTextContent(/Quota cooling down/i);
    expect(screen.queryByTestId("live-studio-approval-drawer")).toBeNull();

    // Crack quick-whip on needs_you -> zero POST + approval reminder + opens approval drawer
    fireEvent.click(screen.getByTestId("studio-desk-whip-actor-needs-you"));
    expect(
      screen.getByTestId("studio-whip-bubble-actor-needs-you"),
    ).toHaveTextContent(/Waiting on your approval/i);
    expect(
      await screen.findByTestId("live-studio-approval-drawer"),
    ).toBeVisible();

    expect(sentMessages).toHaveLength(0);
  });

  it("toggles whip crack sound preference and persists it in localStorage", async () => {
    const { runtime } = setupRuntimeWithRooms();
    renderStudio(runtime);

    const soundBtn = await screen.findByTestId("studio-whip-sound-toggle");
    expect(soundBtn).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(soundBtn);
    expect(soundBtn).toHaveAttribute("aria-pressed", "false");
    expect(window.localStorage.getItem("linger.live-studio.whip-sound")).toBe(
      "off",
    );

    fireEvent.click(soundBtn);
    expect(soundBtn).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem("linger.live-studio.whip-sound")).toBe(
      "on",
    );
  });
});
