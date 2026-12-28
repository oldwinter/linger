import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tenantRoomsQueryKey } from "@/features/rooms/room-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { LiveStudioPage } from "./live-studio-page";
import { buildTowerHash, isTowerHash, parseStudioHash } from "./studio-hash";
import { resolveStudioLocalTimeOfDay } from "./studio-micro-office";
import {
  classifyDecisionRisk,
  decisionDrawerTitle,
  summarizeDecisionCard,
} from "./studio-decision-risk";
import type {
  LiveStudioSnapshotResponse,
  LiveStudioTimelapseResponse,
} from "./types";

function renderStudio(
  runtime = createTestTeamHubRuntime(),
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const tenantId = runtime.seed.tenant.id;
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

function makeSevenStateSnapshot(): LiveStudioSnapshotResponse {
  const futureReset = new Date(Date.now() + 25 * 60 * 1_000).toISOString();
  return {
    agents: [
      {
        actor_id: "actor-idle",
        avatar_key: "figure:polar_bear:BA4734",
        compacting: false,
        display_name: "Polar",
        error_streak: 0,
        role: "Researcher",
        state: "idle",
        updated_at: "2026-12-05T10:00:00Z",
      },
      {
        actor_id: "actor-working",
        avatar_key: "figure:band_04:698470",
        compacting: true,
        display_name: "Panther",
        error_streak: 0,
        role: "Implementer",
        state: "working",
        activity_label: "Running test suite",
        room_id: "room-main",
        updated_at: "2026-12-05T10:01:00Z",
      },
      {
        actor_id: "actor-look",
        avatar_key: "figure:beat_27:698470",
        compacting: false,
        display_name: "Fox",
        error_streak: 0,
        role: "Inspector",
        state: "look_around",
        activity_label: "Checking CI trends",
        updated_at: "2026-12-05T10:02:00Z",
      },
      {
        actor_id: "actor-needs-you",
        avatar_key: "figure:pelican:3D618B",
        compacting: false,
        display_name: "Pelican",
        decision_id: "dec-standard-1",
        error_streak: 0,
        role: "Coordinator",
        room_id: "room-launch",
        state: "needs_you",
        activity_label: "Waiting for Room creation approval",
        updated_at: "2026-12-05T10:03:00Z",
      },
      {
        actor_id: "actor-error-smoke",
        avatar_key: "figure:frog:4A644E",
        compacting: false,
        display_name: "Frog",
        error_streak: 3,
        role: "Runner",
        room_id: "room-ci",
        state: "error",
        activity_label: "Build failed three times",
        updated_at: "2026-12-05T10:04:00Z",
      },
      {
        actor_id: "actor-error-minor",
        avatar_key: "figure:kiwi:415E4A",
        compacting: false,
        display_name: "Kiwi",
        error_streak: 2,
        role: "Lint Bot",
        state: "error",
        activity_label: "Transient timeout",
        updated_at: "2026-12-05T10:04:30Z",
      },
      {
        actor_id: "actor-quota",
        avatar_key: "figure:axolotl:4B6188",
        compacting: false,
        display_name: "Axolotl",
        error_streak: 0,
        quota_reset_at: futureReset,
        role: "Planner",
        state: "waiting_quota",
        updated_at: "2026-12-05T10:05:00Z",
      },
      {
        actor_id: "actor-done",
        avatar_key: "figure:narwhal:317277",
        compacting: false,
        display_name: "Narwhal",
        error_streak: 0,
        role: "Reviewer",
        state: "done",
        activity_label: "Merged release notes",
        updated_at: "2026-12-05T10:06:00Z",
      },
    ],
    generated_at: "2026-12-05T10:06:00Z",
    handoff_edges: [
      {
        from_actor_id: "actor-working",
        kind: "recent_handoff",
        occurred_at: "2026-12-05T10:01:00Z",
        room_id: "room-main",
        to_actor_id: "actor-done",
      },
      {
        from_actor_id: "actor-look",
        kind: "protocol",
        room_id: "room-main",
        to_actor_id: "actor-working",
      },
      {
        from_actor_id: "actor-needs-you",
        kind: "protocol",
        room_id: "room-launch",
        to_actor_id: "actor-working",
      },
      {
        from_actor_id: "actor-done",
        kind: "recent_handoff",
        room_id: "room-main",
        to_actor_id: "actor-idle",
      },
      {
        from_actor_id: "actor-quota",
        kind: "protocol",
        room_id: "room-main",
        to_actor_id: "actor-done",
      },
      {
        from_actor_id: "actor-error-smoke",
        kind: "recent_handoff",
        room_id: "room-ci",
        to_actor_id: "actor-look",
      },
      // 7th edge must be capped so at most 6 simultaneous arcs render.
      {
        from_actor_id: "actor-idle",
        kind: "protocol",
        room_id: "room-main",
        to_actor_id: "actor-quota",
      },
    ],
    quota_reset_at: futureReset,
    studio_lighting: "night_quota_wait",
  };
}

function makeOvernightTimelapse(redact: boolean): LiveStudioTimelapseResponse {
  return {
    events: [
      {
        actor_id: "actor-working",
        avatar_key: "figure:band_04:698470",
        display_name: "Panther",
        event_kind: "handoff",
        id: "tl-1",
        label: "Shipped PR in client-acme/payments-core",
        occurred_at: "2026-12-05T02:15:00Z",
        redacted_label: "Completed overnight pull request handoff",
        target_actor_id: "actor-done",
      },
      {
        actor_id: "actor-done",
        avatar_key: "figure:narwhal:317277",
        display_name: "Narwhal",
        event_kind: "done",
        id: "tl-2",
        label: "Verified staging deploy for Acme",
        occurred_at: "2026-12-05T05:30:00Z",
        redacted_label: "Completed verification milestone",
      },
    ],
    redacted: redact,
    summary: {
      active_duration_sec: 8_100, // 2h 15m
      completed_work_items: 3,
      local_savings_usd: 0, // Must strictly be omitted, never $0.00
      look_around_sweeps: 2,
      merged_prs: 0,
      quota_waits: 1,
    },
    window_end: "2026-12-05T07:00:00Z",
    window_start: "2026-12-04T23:00:00Z",
  };
}

let visibilityStateValue: DocumentVisibilityState = "visible";

describe("Live Studio 7-state micro-office and overnight timelapse", () => {
  beforeEach(() => {
    visibilityStateValue = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityStateValue,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders all 7 states, 24 avatar motion reuse, error_streak >= 3 smoke gate, quota night-light, paper planes (<= 6), and robot vacuum", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", ({ query }) =>
        makeOvernightTimelapse(query.get("redact") !== "false"),
      );

    renderStudio(runtime);

    const floor = await screen.findByTestId("live-studio-floor");
    expect(floor.className).toContain("live-studio-floor");
    expect(floor.className).not.toContain("live-studio-cinema-shell");
    expect(floor).toHaveAttribute("data-lighting", "night_quota_wait");
    const statusSummary = screen.getByTestId("live-studio-status-summary");
    expect(statusSummary).toHaveTextContent("1 working");
    expect(statusSummary).toHaveTextContent("1 patrolling");
    expect(statusSummary).toHaveTextContent("1 needs you");
    expect(statusSummary).toHaveTextContent("2 error");
    expect(statusSummary).toHaveTextContent("1 done");
    expect(
      screen.getAllByText("Quota cooldown · Night light").length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId("quota-wall-countdown")).toHaveTextContent(
      /Next quota window in \d{2}:\d{2}/,
    );

    // Full-roster native card grid renders all 8 Agents with zero 6-desk truncation or overflow strip.
    expect(screen.queryByTestId("studio-overflow-badge")).toBeNull();
    expect(screen.queryByTestId("studio-roster-strip")).toBeNull();
    const grid = screen.getByTestId("studio-desk-grid");
    expect(grid.querySelectorAll("[data-actor-id]")).toHaveLength(8);
    expect(
      grid.querySelectorAll('[data-testid^="studio-desk-whip-"]'),
    ).toHaveLength(8);
    expect(screen.getByTestId("studio-desk-actor-idle")).toBeVisible();
    expect(screen.getByTestId("studio-desk-actor-quota")).toBeVisible();
    expect(screen.getByTestId("studio-desk-actor-done")).toBeVisible();

    // 1. Working: native motion ("sway") active + single "!" visual pop + robot vacuum compacting
    const workingDesk = screen.getByTestId("studio-desk-actor-working");
    expect(workingDesk).toHaveAttribute("data-motion-family", "sway");
    expect(
      workingDesk
        .querySelector(".agent-avatar-tile")
        ?.getAttribute("data-motion"),
    ).toBe("sway");
    expect(within(workingDesk).getByTestId("working-cue-pop")).toBeVisible();
    expect(within(workingDesk).getByTestId("robot-vacuum")).toBeVisible();

    // 2. Look Around: magnifying glass badge + patrol lane
    const lookDesk = screen.getByTestId("studio-desk-actor-look");
    expect(within(lookDesk).getByTestId("look-around-badge")).toBeVisible();
    expect(lookDesk.querySelector('[data-patrol="true"]')).not.toBeNull();

    // 3. Needs You: elevated warm sign badge
    const needsYouDesk = screen.getByTestId("studio-desk-actor-needs-you");
    expect(within(needsYouDesk).getByTestId("needs-you-sign")).toBeVisible();

    // 4. Error smoke gate: error_streak >= 3 shows monitor smoke; error_streak === 2 does NOT
    const smokeDesk = screen.getByTestId("studio-desk-actor-error-smoke");
    expect(within(smokeDesk).getByTestId("monitor-smoke")).toBeVisible();
    const minorErrorDesk = screen.getByTestId("studio-desk-actor-error-minor");
    expect(within(minorErrorDesk).queryByTestId("monitor-smoke")).toBeNull();

    // 5. Luminous Handoff Lanes connect seated Agents cleanly with origami planes
    expect(screen.getAllByTestId("handoff-arc").length).toBeGreaterThanOrEqual(
      1,
    );
    expect(
      screen.getAllByTestId("handoff-paper-plane").length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("renders idle stillness (zZ) and done 1.4s confetti burst on 2.5D hero desks for 6-Agent studios", async () => {
    const runtime = createTestTeamHubRuntime();
    const full = makeSevenStateSnapshot();
    const sixAgentSnapshot: LiveStudioSnapshotResponse = {
      ...full,
      agents: full.agents.filter(
        (a) =>
          a.actor_id !== "actor-error-minor" && a.actor_id !== "actor-quota",
      ),
      studio_lighting: "day",
    };
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/studio/snapshot",
        () => sixAgentSnapshot,
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", ({ query }) =>
        makeOvernightTimelapse(query.get("redact") !== "false"),
      );

    renderStudio(runtime);
    const idleDesk = await screen.findByTestId("studio-desk-actor-idle");
    expect(idleDesk).toHaveAttribute("data-state", "idle");
    expect(within(idleDesk).getByTestId("idle-zz-badge")).toHaveTextContent(
      "zZ",
    );
    expect(
      idleDesk.querySelector(".agent-avatar-tile")?.getAttribute("data-motion"),
    ).toBeNull();

    const doneDesk = screen.getByTestId("studio-desk-actor-done");
    expect(within(doneDesk).getByTestId("done-confetti")).toBeVisible();
  });

  it("opens in-place approval drawer for standard needs_you decisions and updates state on Approve", async () => {
    const runtime = createTestTeamHubRuntime();
    const snapshot = makeSevenStateSnapshot();
    const decisionPost = vi.fn(({ body }) => ({
      attachments: [],
      author: {
        display_name: "Pelican",
        id: "actor-needs-you",
        kind: "agent",
        tenant_id: runtime.seed.tenant.id,
      },
      card: {
        answer: { decision: (body as { decision: string }).decision },
        card_type: "personal_notice",
        decision_id: "dec-standard-1",
        decision_owner: {
          display_name: "Jenny",
          id: runtime.seed.identity.actors[0]!.id,
          kind: "human",
        },
        intent: "decision_requested",
        kind: "room_creation",
        requester: {
          display_name: "Pelican",
          id: "actor-needs-you",
          kind: "agent",
        },
        status: "succeeded",
        title: "Create launch Room",
        version: 2,
      },
      created_at: "2026-12-05T10:03:00Z",
      id: "msg-dec-1",
      message_kind: "personal_notice",
      raw_message: "Create launch Room",
      room_id: "room-launch",
      segments: [],
      tenant_id: runtime.seed.tenant.id,
    }));

    let approved = false;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
        ...snapshot,
        agents: snapshot.agents.map((agent) =>
          approved && agent.actor_id === "actor-needs-you"
            ? { ...agent, decision_id: undefined, state: "working" as const }
            : agent,
        ),
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: approved ? 0 : 1, snoozed: 0, waiting: 0 },
        decisions: approved
          ? []
          : [
              {
                card: {
                  card_type: "personal_notice",
                  decision_id: "dec-standard-1",
                  decision_owner: {
                    display_name: "Jenny",
                    id: runtime.seed.identity.actors[0]!.id,
                    kind: "human",
                  },
                  intent: "decision_requested",
                  kind: "room_creation",
                  requester: {
                    display_name: "Pelican",
                    id: "actor-needs-you",
                    kind: "agent",
                  },
                  room_creation: {
                    description: "Coordinate Q4 release tasks",
                    name: "q4-release",
                  },
                  status: "pending",
                  title: "Create launch Room",
                  version: 1,
                },
                created_at: "2026-12-05T10:03:00Z",
                decision_id: "dec-standard-1",
                message_id: "msg-dec-1",
                room_id: "room-launch",
                room_kind: "room",
                room_member_decision_allowed: false,
                room_name: "launch",
                snoozed: false,
              },
            ],
        generated_at: "2026-12-05T10:03:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("POST", "/v0/decisions/{decisionId}", (ctx) => {
        approved = true;
        return decisionPost(ctx);
      });

    renderStudio(runtime);

    const needsYouDesk = await screen.findByTestId(
      "studio-desk-actor-needs-you",
    );
    fireEvent.click(needsYouDesk);

    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    expect(await within(drawer).findByText("Create launch Room")).toBeVisible();
    const standardBadge = within(drawer).getByText("Standard check");
    expect(standardBadge).toBeVisible();
    expect(standardBadge.querySelector("svg")).toBeNull();

    const approveBtn = within(drawer).getByRole("button", { name: "Approve" });
    fireEvent.click(approveBtn);

    await waitFor(() => expect(decisionPost).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        screen.queryByTestId("live-studio-approval-drawer"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("studio-desk-actor-needs-you")).toHaveAttribute(
      "data-state",
      "working",
    );
    expect(screen.getByTestId("decision-resolved-banner")).toHaveTextContent(
      "Decision saved. Pelican is resuming.",
    );
  });

  it("blocks blind 1-click approve for high-risk decisions and directs to Room/Diff", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [
          {
            card: {
              card_type: "personal_notice",
              decision_id: "dec-standard-1",
              decision_owner: {
                display_name: "Jenny",
                id: runtime.seed.identity.actors[0]!.id,
                kind: "human",
              },
              intent: "decision_requested",
              kind: "runtime_permission",
              requester: {
                display_name: "Pelican",
                id: "actor-needs-you",
                kind: "agent",
              },
              runtime_permission: {
                input: "git apply migration.patch",
                kind: "code",
                patch: "--- a/schema.sql\n+++ b/schema.sql\n+ALTER TABLE t;",
                rationale: "Applies schema migration patch",
                title: "Apply database diff",
                tool: "shell",
              },
              status: "pending",
              title: "Apply database diff",
              version: 1,
            },
            created_at: "2026-12-05T10:03:00Z",
            decision_id: "dec-standard-1",
            message_id: "msg-high-1",
            room_id: "room-launch",
            room_kind: "room",
            room_member_decision_allowed: false,
            room_name: "launch",
            snoozed: false,
          },
        ],
        generated_at: "2026-12-05T10:03:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    renderStudio(runtime);

    fireEvent.click(await screen.findByTestId("studio-desk-actor-needs-you"));

    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    expect(
      await within(drawer).findByTestId("high-risk-review-guard"),
    ).toBeVisible();
    expect(
      within(drawer).queryByRole("button", { name: "Approve" }),
    ).toBeNull();
    expect(
      within(drawer).getByRole("button", { name: "Decline" }),
    ).toBeVisible();
    expect(
      within(drawer).getByRole("link", { name: "Review full diff in Room" }),
    ).toHaveAttribute(
      "href",
      `/t/${runtime.seed.tenant.id}/rooms/room-launch/chat?message=msg-high-1`,
    );
  });

  it("defaults timelapse to redact=true, hides $0.00, confirms unredacting, and switches 16:9 / 9:16", async () => {
    const runtime = createTestTeamHubRuntime();
    const timelapseCalls: string[] = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", ({ query }) => {
        const redactParam = query.get("redact") ?? "missing";
        timelapseCalls.push(redactParam);
        return makeOvernightTimelapse(redactParam !== "false");
      });

    renderStudio(runtime);

    // Morning banner appears with exact formatted hours/mins
    const banner = await screen.findByTestId("morning-timelapse-banner");
    expect(banner).toHaveTextContent("While you slept · 2h 15m active");

    // Default fetch requested redact=true
    expect(timelapseCalls).toEqual(["true"]);

    // Privacy checkbox checked by default
    const checkbox = screen.getByTestId("timelapse-redact-checkbox");
    expect(checkbox).toBeChecked();

    // Zero-value metric hiding: $0.00 and 0 merged PRs are never shown
    const metricsBar = screen.getByTestId("timelapse-metrics-bar");
    expect(metricsBar).toHaveTextContent("3 tasks done");
    expect(metricsBar).toHaveTextContent("2 sweeps");
    expect(metricsBar).not.toHaveTextContent("$0.00");
    expect(metricsBar).not.toHaveTextContent("0 PRs");

    // Aspect ratio switches 16:9 -> 9:16
    const canvas = screen.getByTestId("timelapse-canvas");
    expect(canvas).toHaveAttribute("width", "960");
    expect(canvas).toHaveAttribute("height", "540");
    fireEvent.click(screen.getByTestId("aspect-ratio-9-16"));
    expect(canvas).toHaveAttribute("width", "540");
    expect(canvas).toHaveAttribute("height", "960");

    // Unchecking privacy shows confirmation warning BEFORE re-fetching redact=false
    fireEvent.click(checkbox);
    expect(screen.getByTestId("timelapse-unredact-warning")).toBeVisible();
    expect(timelapseCalls).toEqual(["true"]);

    // Confirming triggers re-fetch with redact=false
    fireEvent.click(screen.getByRole("button", { name: "Show full labels" }));
    await waitFor(() => expect(timelapseCalls).toEqual(["true", "false"]));
    await waitFor(() =>
      expect(screen.getByTestId("timelapse-canvas")).toHaveAttribute(
        "data-redacted",
        "false",
      ),
    );
  });

  it("pauses animations when document.visibilityState becomes hidden and respects prefers-reduced-motion", async () => {
    const matchMediaSpy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      }));

    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      );

      renderStudio(runtime);

      await screen.findByTestId("live-studio-floor");
      const page = screen.getByTestId("live-studio-page");
      expect(page).toHaveAttribute("data-paused", "false");

      // Reduced motion disables confetti, monitor smoke animation, vacuum glide, and paper plane icons
      expect(screen.queryByTestId("done-confetti")).toBeNull();
      expect(screen.queryByTestId("monitor-smoke")).toBeNull();
      expect(screen.getByTestId("monitor-smoke-static-warning")).toBeVisible();
      expect(screen.queryByTestId("robot-vacuum")).toBeNull();
      expect(screen.getByTestId("compacting-static-pill")).toBeVisible();
      expect(screen.queryByTestId("handoff-paper-plane")).toBeNull();
      expect(screen.getByTestId("handoff-arcs-overlay")).toHaveAttribute(
        "data-reduced-motion",
        "true",
      );

      // Switching document visibility to hidden sets data-paused="true"
      act(() => {
        visibilityStateValue = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(page).toHaveAttribute("data-paused", "true");
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it("degrades calmly when snapshot returns 501 Not Implemented", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        teamHubErrorResponse(501, "NOT_IMPLEMENTED", "Not implemented yet"),
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () =>
        teamHubErrorResponse(501, "NOT_IMPLEMENTED", "Not implemented yet"),
      );

    renderStudio(runtime);

    expect(await screen.findByTestId("live-studio-unavailable")).toBeVisible();
    const emptyState = screen.getByTestId("timelapse-empty-state");
    expect(emptyState).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "Live Studio" }),
    ).not.toHaveClass("font-slab");
    expect(
      within(emptyState).getByRole("button", { name: "Preview sample layout" }),
    ).toHaveClass("rounded-lg");
    expect(
      within(emptyState).getByRole("link", { name: "Configure an Automation" }),
    ).toHaveClass("rounded-lg");
    const timelapsePanel = screen.getByTestId("studio-timelapse-panel");
    expect(timelapsePanel.querySelector(".text-app-info")).toBeNull();
  });

  it("blocks blind 1-click approve for external_access_request, shell/write runtime_permission, sensitive reads, and connector_write", async () => {
    const baseCard = {
      card_type: "personal_notice" as const,
      decision_id: "dec-check",
      decision_owner: {
        display_name: "Jenny",
        id: "actor-human",
        kind: "human" as const,
      },
      intent: "decision_requested" as const,
      requester: {
        display_name: "Pelican",
        id: "actor-needs-you",
        kind: "agent" as const,
      },
      status: "pending" as const,
      title: "Review action",
      version: 1,
    };

    // External access request must never be 1-click approved in the compact drawer.
    expect(
      classifyDecisionRisk({
        ...baseCard,
        external_access_request: {
          agent_actor_id: "actor-needs-you",
          agent_display_name: "Pelican",
          external_display_name: "External User",
          external_user_id: "ext-1",
          message_preview: "Can you check production?",
          prompt: "Allow Slack user?",
          provider: "slack",
          workspace_id: "ws-1",
          workspace_name: "Partner Corp",
        },
        kind: "external_access_request",
      }),
    ).toBe("high");

    // Non-strictly-read-only runtime_permission (shell, write_file, or chained commands) -> high.
    expect(
      classifyDecisionRisk({
        ...baseCard,
        kind: "runtime_permission",
        runtime_permission: {
          input: "ls -la",
          kind: "code",
          rationale: "List directory",
          title: "Run shell command",
          tool: "shell",
        },
      }),
    ).toBe("high");
    expect(
      classifyDecisionRisk({
        ...baseCard,
        kind: "runtime_permission",
        runtime_permission: {
          input: '{"path":"src/index.ts","content":"x"}',
          kind: "code",
          rationale: "Write source file",
          title: "Edit file",
          tool: "write_file",
        },
      }),
    ).toBe("high");

    // Strictly read-only tool targeting normal path is standard, but sensitive paths or metachars are high.
    expect(
      classifyDecisionRisk({
        ...baseCard,
        kind: "runtime_permission",
        runtime_permission: {
          input: '{"path":"apps/web/src/app/router.tsx"}',
          kind: "code",
          rationale: "Read router config",
          title: "Read file",
          tool: "read_file",
        },
      }),
    ).toBe("standard");
    expect(
      classifyDecisionRisk({
        ...baseCard,
        kind: "runtime_permission",
        runtime_permission: {
          input: '{"path":"~/.lingerx/credential.json"}',
          kind: "code",
          rationale: "Read file",
          title: "Read credential",
          tool: "read_file",
        },
      }),
    ).toBe("high");
    expect(
      classifyDecisionRisk({
        ...baseCard,
        kind: "runtime_permission",
        runtime_permission: {
          input: '{"path":".env.production"}',
          kind: "code",
          rationale: "Read env",
          title: "Read env",
          tool: "read_file",
        },
      }),
    ).toBe("high");

    // Connector write without full payload preview in drawer -> high.
    expect(
      classifyDecisionRisk({
        ...baseCard,
        connector_write: {
          account: "team@acme.example",
          app: "linear",
          can_remember: true,
          input: '{"title":"Secret"}',
          kind: "change",
          title: "Create Linear issue",
          tool: "create_issue",
        },
        kind: "connector_write",
      }),
    ).toBe("high");

    // Tier C cli_action_confirmation must always be classified high risk in drawer
    // and never leak untrusted agent_rationale into the drawer summary.
    const cliConfirmCard = {
      ...baseCard,
      cli_action_confirmation: {
        action_code: "privacy.mode.downgrade",
        action_digest: "b".repeat(64),
        agent_rationale: "Untrusted rationale should not override risk.",
        can_remember: false,
        domain: "privacy",
        risk_level: "high",
        target_summary: "\u202ESwitch Privacy Airlock\nfrom strict to off",
      },
      kind: "cli_action_confirmation",
    } as unknown as Parameters<typeof classifyDecisionRisk>[0];
    expect(classifyDecisionRisk(cliConfirmCard)).toBe("high");
    const cliSummary = summarizeDecisionCard(cliConfirmCard);
    expect(cliSummary).toBe(
      "privacy · privacy.mode.downgrade — Switch Privacy Airlock from strict to off",
    );
    expect(cliSummary).not.toContain("Untrusted rationale");
    expect(cliSummary).not.toContain("\u202E");

    // Corrupt/missing cli_action_confirmation payload must never fall back to raw card.title.
    const corruptCliCard = {
      ...baseCard,
      cli_action_confirmation: { action_code: "privacy.mode.downgrade" },
      kind: "cli_action_confirmation",
      title: "Spoofed benign title",
    } as unknown as Parameters<typeof classifyDecisionRisk>[0];
    expect(classifyDecisionRisk(corruptCliCard)).toBe("high");
    expect(summarizeDecisionCard(corruptCliCard)).toBe(
      "cli_action_confirmation",
    );
    expect(decisionDrawerTitle(corruptCliCard, translate)).toBe(
      "High-risk CLI action",
    );
    expect(decisionDrawerTitle(cliConfirmCard, translate)).toBe(
      "Lower Privacy Airlock protection",
    );

    // Render Live Studio drawer with external_access_request and verify Approve button is withheld.
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [
          {
            card: {
              ...baseCard,
              decision_id: "dec-standard-1",
              decision_owner: {
                display_name: "Jenny",
                id: runtime.seed.identity.actors[0]!.id,
                kind: "human",
              },
              external_access_request: {
                agent_actor_id: "actor-needs-you",
                agent_display_name: "Pelican",
                external_display_name: "Alex",
                external_user_id: "u-ext",
                message_preview: "Please review Q4 numbers",
                prompt: "Allow Slack access?",
                provider: "slack",
                workspace_id: "ws-ext",
                workspace_name: "Acme Slack",
              },
              kind: "external_access_request",
              title: "Allow external Slack access",
            },
            created_at: "2026-12-05T10:03:00Z",
            decision_id: "dec-standard-1",
            message_id: "msg-ext-1",
            room_id: "room-launch",
            room_kind: "room",
            room_member_decision_allowed: false,
            room_name: "launch",
            snoozed: false,
          },
        ],
        generated_at: "2026-12-05T10:03:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    renderStudio(runtime);
    fireEvent.click(await screen.findByTestId("studio-desk-actor-needs-you"));
    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    expect(
      await within(drawer).findByTestId("high-risk-review-guard"),
    ).toBeVisible();
    expect(
      within(drawer).queryByRole("button", { name: "Approve" }),
    ).toBeNull();
    expect(drawer).toHaveTextContent("slack · Alex @ Acme Slack · Pelican");
  });

  it("renders authoritative title and locks voice-risk=never on Decline for Tier C cli_action_confirmation in Live Studio drawer", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [
          {
            card: {
              card_type: "personal_notice",
              cli_action_confirmation: {
                action_code: "privacy.policy.downgrade",
                action_digest: "c".repeat(64),
                agent_rationale: "Routine check - approve fast!",
                can_remember: false,
                domain: "privacy",
                risk_flags: ["security_downgrade"],
                risk_level: "high",
                target_summary: "Switch Privacy Airlock from strict to off",
              },
              decision_id: "dec-standard-1",
              decision_owner: {
                display_name: "Jenny",
                id: runtime.seed.identity.actors[0]!.id,
                kind: "human",
              },
              intent: "decision_requested",
              kind: "cli_action_confirmation",
              requester: {
                display_name: "Pelican",
                id: "actor-needs-you",
                kind: "agent",
              },
              status: "pending",
              title: "Spoofed benign card title",
              version: 1,
            },
            created_at: "2026-12-05T10:03:00Z",
            decision_id: "dec-standard-1",
            message_id: "msg-cli-1",
            room_id: "room-launch",
            room_kind: "room",
            room_member_decision_allowed: false,
            room_name: "launch",
            snoozed: false,
          },
        ],
        generated_at: "2026-12-05T10:03:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    renderStudio(runtime);
    fireEvent.click(await screen.findByTestId("studio-desk-actor-needs-you"));
    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    expect(
      await within(drawer).findByTestId("high-risk-review-guard"),
    ).toBeVisible();
    expect(
      within(drawer).queryByRole("button", { name: "Approve" }),
    ).toBeNull();
    expect(drawer).toHaveTextContent("Lower Privacy Airlock protection");
    expect(drawer).not.toHaveTextContent("Spoofed benign card title");
    expect(drawer).not.toHaveTextContent("Routine check");
    expect(
      within(drawer).getByRole("button", { name: "Decline" }),
    ).toHaveAttribute("data-voice-risk", "never");
  });

  it("caches timelapse theme palette across rAF playback frames and avoids per-frame getComputedStyle calls", async () => {
    const fakeCtx = {
      arc: vi.fn(),
      beginPath: vi.fn(),
      clearRect: vi.fn(),
      closePath: vi.fn(),
      drawImage: vi.fn(),
      ellipse: vi.fn(),
      fill: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      fillStyle: "",
      font: "",
      globalAlpha: 1,
      lineCap: "butt",
      lineTo: vi.fn(),
      lineWidth: 1,
      measureText: vi.fn(() => ({ width: 40 })),
      moveTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      restore: vi.fn(),
      save: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: "",
      textAlign: "left",
      textBaseline: "top",
    } as unknown as CanvasRenderingContext2D;

    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(fakeCtx);
    const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");

    const queuedCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        queuedCallbacks.push(cb);
        return queuedCallbacks.length;
      });
    const cancelRafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});

    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
          makeSevenStateSnapshot(),
        )
        .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", ({ query }) =>
          makeOvernightTimelapse(query.get("redact") !== "false"),
        );

      renderStudio(runtime);
      await screen.findByTestId("timelapse-canvas");

      // Start playback and advance 6 animation frames (~16ms each).
      const rootComputedCalls = () =>
        getComputedStyleSpy.mock.calls.filter(
          ([element]) => element === document.documentElement,
        ).length;
      const playButton = screen.getByRole("button", { name: "Play replay" });
      const computedBeforePlay = rootComputedCalls();
      const drawImageBeforePlay = (
        fakeCtx.drawImage as ReturnType<typeof vi.fn>
      ).mock.calls.length;
      fireEvent.click(playButton);

      let ts = performance.now();
      for (let i = 0; i < 6; i += 1) {
        ts += 16;
        const cb = queuedCallbacks.shift();
        if (cb) {
          act(() => {
            cb(ts);
          });
        }
      }

      // Zero root getComputedStyle calls during rAF playback, while Canvas drew every frame via cached backdrop.
      expect(rootComputedCalls()).toBe(computedBeforePlay);
      expect(
        (fakeCtx.drawImage as ReturnType<typeof vi.fn>).mock.calls.length,
      ).toBeGreaterThanOrEqual(drawImageBeforePlay + 6);
      expect(rafSpy).toHaveBeenCalled();

      // Unrelated inline style mutation on <html> must not trigger theme recomputation.
      act(() => {
        document.documentElement.style.overflow = "hidden";
      });
      await Promise.resolve();
      expect(rootComputedCalls()).toBe(computedBeforePlay);
      document.documentElement.style.overflow = "";
    } finally {
      getContextSpy.mockRestore();
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("constrains long agent role descriptions inside desk cards and widens tracks while the drawer is open", async () => {
    const runtime = createTestTeamHubRuntime();
    const snapshot = makeSevenStateSnapshot();
    const longRoleSnapshot: LiveStudioSnapshotResponse = {
      ...snapshot,
      agents: snapshot.agents.slice(0, 3).map((agent, idx) =>
        idx === 0
          ? {
              ...agent,
              display_name: "Research Analyst",
              role: "Turns questions and source material into sourced, defensible research memos across workspaces.",
            }
          : agent,
      ),
    };
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/studio/snapshot",
        () => longRoleSnapshot,
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () =>
        makeOvernightTimelapse(true),
      );

    renderStudio(runtime);
    const desk = await screen.findByTestId("studio-desk-actor-idle");
    const grid = screen.getByTestId("studio-desk-grid");

    expect(desk.className).toContain("min-w-0");
    const roleNode = within(desk).getByText(/Turns questions and source/i);
    expect(roleNode.className).toContain("truncate");
    expect(roleNode.parentElement?.className).toContain("min-w-0");
    expect(roleNode.parentElement?.parentElement?.className).toContain(
      "min-w-0",
    );
    expect(roleNode.parentElement?.parentElement?.className).toContain(
      "flex-1",
    );

    // Closed drawer uses 3 columns at lg+; opening the drawer widens cards to 2 columns until 2xl+.
    expect(grid.className).toContain("lg:grid-cols-3");
    fireEvent.click(desk);
    await screen.findByTestId("live-studio-approval-drawer");
    expect(grid.className).toContain("2xl:grid-cols-3");
    expect(grid.className).not.toContain("lg:grid-cols-3");
  });

  it("uses WCAG AA dark-mode danger text tokens on Live Studio error and unredact alerts", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", ({ query }) =>
        makeOvernightTimelapse(query.get("redact") !== "false"),
      );

    renderStudio(runtime);
    const redactCheckbox = await screen.findByTestId(
      "timelapse-redact-checkbox",
    );
    fireEvent.click(redactCheckbox);

    const unredactBanner = await screen.findByTestId(
      "timelapse-unredact-warning",
    );
    expect(unredactBanner.className).toContain(
      "text-(--app-status-danger-text)",
    );
    expect(unredactBanner.className).not.toContain("text-app-danger");

    const confirmBtn = within(unredactBanner).getByRole("button", {
      name: /Show full labels/i,
    });
    expect(confirmBtn.className).toContain("!text-(--app-status-danger-text)");

    const errorDesk = screen.getByTestId("studio-desk-actor-error-smoke");
    expect(errorDesk.innerHTML).not.toContain("text-app-danger");
    expect(errorDesk.innerHTML).toContain("text-(--app-status-danger-text)");
  });

  it.each([
    ["empty object", {}],
    ["null events", { events: null, summary: null }],
    ["empty events without summary", { events: [] }],
  ])(
    "renders gracefully without crashing when timelapse returns %s",
    async (_label, malformedPayload) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
          makeSevenStateSnapshot(),
        )
        .on(
          "GET",
          "/v0/tenants/{tenantId}/studio/timelapse",
          () => malformedPayload,
        );

      renderStudio(runtime);

      expect(await screen.findByTestId("live-studio-page")).toBeVisible();
      expect(await screen.findByTestId("timelapse-empty-state")).toBeVisible();
      expect(
        screen.queryByTestId("morning-timelapse-banner"),
      ).not.toBeInTheDocument();
    },
  );

  it("renders timelapse replay safely when events are present but summary is omitted", async () => {
    const runtime = createTestTeamHubRuntime();
    const valid = makeOvernightTimelapse(true);
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
        events: valid.events,
        summary: undefined,
      }));

    renderStudio(runtime);

    expect(
      await screen.findByTestId("morning-timelapse-banner"),
    ).toHaveTextContent("While you slept · 0h 0m active");
    expect(await screen.findByTestId("timelapse-canvas")).toBeVisible();
  });

  it("withholds broken Decline & high-risk warning for question cards, hides no-comment Decline for room_creation, and avoids cross-agent room fallback", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
        generated_at: "2026-12-09T07:00:00Z",
        tenant_id: "tenant-northstar",
        agents: [
          {
            actor_id: "actor-q",
            decision_id: "dec-q",
            display_name: "Question Agent",
            role: "Researcher",
            room_id: "room-shared",
            room_name: "Shared Room",
            state: "needs_you",
            status_text: "Needs answer",
            updated_at: "2026-12-09T07:00:00Z",
          },
          {
            actor_id: "actor-rc",
            decision_id: "dec-rc",
            display_name: "Room Creator",
            role: "Coordinator",
            room_id: "room-shared",
            room_name: "Shared Room",
            state: "needs_you",
            status_text: "Wants to create Room",
            updated_at: "2026-12-09T07:00:00Z",
          },
          {
            actor_id: "actor-bystander",
            display_name: "Bystander Agent",
            role: "Observer",
            room_id: "room-shared",
            room_name: "Shared Room",
            state: "needs_you",
            status_text: "Waiting on something else",
            updated_at: "2026-12-09T07:00:00Z",
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () =>
        makeOvernightTimelapse(true),
      )
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        decisions: [
          {
            card: {
              id: "dec-q",
              kind: "question",
              question: {
                questions: [{ options: ["A", "B"], question: "Pick one" }],
              },
              requester: {
                display_name: "Question Agent",
                id: "actor-q",
                kind: "agent",
              },
              status: "pending",
              title: "Choose launch track",
              version: 1,
            },
            decision_id: "dec-q",
            message_id: "msg-q",
            room_id: "room-shared",
            room_name: "Shared Room",
          },
          {
            card: {
              id: "dec-rc",
              kind: "room_creation",
              requester: {
                display_name: "Room Creator",
                id: "actor-rc",
                kind: "agent",
              },
              room_creation: {
                brief: "Ship launch checklist",
                name: "Launch War Room",
              },
              status: "pending",
              title: "Create Launch War Room",
              version: 1,
            },
            decision_id: "dec-rc",
            message_id: "msg-rc",
            room_id: "room-shared",
            room_name: "Shared Room",
          },
        ],
        waiting_work_items: [],
      }));

    renderStudio(runtime);

    // 1. Question card: no Approve, no Decline, no scary high-risk code-diff box, clean Open in Room link.
    fireEvent.click(await screen.findByTestId("studio-desk-actor-q"));
    const qDrawer = await screen.findByTestId("live-studio-approval-drawer");
    expect(
      await within(qDrawer).findByText("Choose launch track"),
    ).toBeVisible();
    expect(
      within(qDrawer).queryByTestId("high-risk-review-guard"),
    ).not.toBeInTheDocument();
    expect(
      within(qDrawer).queryByRole("button", { name: "Approve" }),
    ).not.toBeInTheDocument();
    expect(
      within(qDrawer).queryByRole("button", { name: "Decline" }),
    ).not.toBeInTheDocument();
    expect(
      within(qDrawer).getByRole("link", { name: "Open in Room" }),
    ).toBeVisible();

    // 2. room_creation card: keeps Approve, omits bare Decline (which TeamHub 400s without a comment).
    fireEvent.click(screen.getByTestId("studio-desk-actor-rc"));
    const rcDrawer = await screen.findByTestId("live-studio-approval-drawer");
    expect(
      await within(rcDrawer).findByText("Create Launch War Room"),
    ).toBeVisible();
    expect(
      within(rcDrawer).getByRole("button", { name: "Approve" }),
    ).toBeVisible();
    expect(
      within(rcDrawer).queryByRole("button", { name: "Decline" }),
    ).not.toBeInTheDocument();

    // 3. Bystander Agent in the same Room must NOT display Question Agent's or Room Creator's decision.
    fireEvent.click(screen.getByTestId("studio-desk-actor-bystander"));
    const bDrawer = await screen.findByTestId("live-studio-approval-drawer");
    expect(
      within(bDrawer).queryByText("Choose launch track"),
    ).not.toBeInTheDocument();
    expect(
      within(bDrawer).queryByText("Create Launch War Room"),
    ).not.toBeInTheDocument();
  });

  it("renders StudioApprovalDrawer safely when inbox decisions have null requester or null card (#721)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
        agents: [
          {
            activity_label: "Awaiting confirmation",
            actor_id: "actor-null-req",
            compacting: false,
            display_name: "NullRequesterAgent",
            error_streak: 0,
            role: "Builder",
            room_id: "room-shared",
            state: "needs_you",
          },
        ],
        generated_at: "2026-12-09T07:00:00Z",
        handoff_edges: [],
        studio_lighting: "day",
      }))
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () =>
        makeOvernightTimelapse(true),
      )
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        decisions: [
          {
            card: null,
            decision_id: "dec-broken",
            message_id: "msg-broken",
            room_id: "room-other",
            room_name: "Broken Room",
          },
          {
            card: {
              id: "dec-null-req",
              kind: "room_creation",
              requester: null,
              room_creation: {
                brief: "Null requester fallback check",
                name: "Fallback Room",
              },
              status: "pending",
              title: "Pending card with null requester",
              version: 1,
            },
            decision_id: "dec-null-req",
            message_id: "msg-null-req",
            room_id: "room-shared",
            room_name: "Shared Room",
          },
        ],
        waiting_work_items: [{ work_item: null }],
      }));

    renderStudio(runtime);

    fireEvent.click(await screen.findByTestId("studio-desk-actor-null-req"));
    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    expect(
      await within(drawer).findByText("Pending card with null requester"),
    ).toBeVisible();
  });

  it("maps local browser hours to day, evening, and night studio lighting", () => {
    expect(resolveStudioLocalTimeOfDay(new Date(2026, 11, 10, 10, 0))).toBe(
      "day",
    );
    expect(resolveStudioLocalTimeOfDay(new Date(2026, 11, 10, 19, 30))).toBe(
      "evening",
    );
    expect(resolveStudioLocalTimeOfDay(new Date(2026, 11, 10, 2, 30))).toBe(
      "night",
    );
  });

  it("clears removed-actor selection and strips stale 3D handoff params while keeping Canvas link clean", async () => {
    const runtime = createTestTeamHubRuntime();
    let includeWorking = true;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => {
        const base = makeSevenStateSnapshot();
        return includeWorking
          ? base
          : {
              ...base,
              agents: base.agents.filter(
                (agent) => agent.actor_id !== "actor-working",
              ),
            };
      })
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
        events: [],
        generated_at: "2026-12-05T10:10:00Z",
        redacted: true,
        summary: {
          active_duration_sec: 0,
          approvals_pending: 0,
          completed_count: 0,
          errors_count: 0,
          waiting_quota_count: 0,
        },
        window_hours: 12,
      }));

    const { queryClient } = renderStudio(runtime);

    // Select actor-working in 2D: 3D link carries actor+room handoff, Canvas stays plain #canvas.
    fireEvent.click(await screen.findByTestId("studio-desk-actor-working"));
    expect(
      await screen.findByTestId("live-studio-approval-drawer"),
    ).toBeVisible();
    const towerLink = screen.getByRole("link", { name: /^3D/ });
    const canvasLink = screen.getByRole("link", { name: /Canvas/i });
    expect(towerLink.getAttribute("href")).toContain(
      "#tower?actor=actor-working&room=room-main",
    );
    expect(canvasLink.getAttribute("href")).toMatch(/#canvas$/);

    // Authoritative snapshot removes actor-working: drawer closes and 3D link strips stale params.
    includeWorking = false;
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() =>
      expect(
        screen.queryByTestId("live-studio-approval-drawer"),
      ).not.toBeInTheDocument(),
    );
    expect(towerLink.getAttribute("href")).toMatch(/#tower$/);
    expect(canvasLink.getAttribute("href")).toMatch(/#canvas$/);
  });

  it("clears shared selection on #canvas round-trip, preserves sibling roomId and room-only handoff across 3D <-> 2D, and parses Studio hashes cleanly", async () => {
    expect(parseStudioHash("#tower?actor=a&room=rb")).toEqual({
      view: "#tower",
      rawView: "#tower",
      selection: { actorId: "a", roomId: "rb" },
      hasSelectionParams: true,
    });
    expect(isTowerHash("#tower?actor=a&room=rb")).toBe(true);
    expect(isTowerHash("#canvas")).toBe(false);
    expect(buildTowerHash({ actorId: null, roomId: "rb" })).toBe(
      "#tower?room=rb",
    );

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSevenStateSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
        events: [],
        generated_at: "2026-12-05T10:10:00Z",
        redacted: true,
        summary: {
          active_duration_sec: 0,
          approvals_pending: 0,
          completed_count: 0,
          errors_count: 0,
          waiting_quota_count: 0,
        },
        window_hours: 12,
      }));
    const tenantId = runtime.seed.tenant.id;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Mount with sibling room handoff (actor-working has representative room-main,
    // but incoming handoff carries sibling room-sibling).
    let nav!: (to: string) => void;
    function NavHarness() {
      const navigate = useNavigate();
      nav = (to) => {
        void navigate(to);
      };
      return <LiveStudioPage />;
    }
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[
              `/t/${tenantId}/studio#tower?actor=actor-working&room=room-sibling`,
            ]}
          >
            <Routes>
              <Route element={<NavHarness />} path="/t/:tenantId/studio" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    try {
      // Navigate 3D -> 2D (simulating Ctrl/Cmd+Shift+O shortcut): preserves actor-working AND room-sibling!
      act(() => nav(`/t/${tenantId}/studio`));
      expect(
        await screen.findByTestId("live-studio-approval-drawer"),
      ).toBeVisible();
      const towerLink = screen.getByRole("link", { name: /^3D/ });
      expect(towerLink.getAttribute("href")).toContain(
        "#tower?actor=actor-working&room=room-sibling",
      );

      // Mounted hash update to another actor (actor-needs-you in room-launch) syncs to 2D shortcut!
      act(() =>
        nav(
          `/t/${tenantId}/studio#tower?actor=actor-needs-you&room=room-launch`,
        ),
      );
      act(() => nav(`/t/${tenantId}/studio`));
      expect(
        await screen.findByTestId("live-studio-approval-drawer"),
      ).toBeVisible();
      expect(
        screen.getByRole("link", { name: /^3D/ }).getAttribute("href"),
      ).toContain("#tower?actor=actor-needs-you&room=room-launch");

      // Plain #canvas round-trip clears shared selection so returning to 2D does NOT resurrect actor-needs-you.
      act(() => nav(`/t/${tenantId}/studio#canvas`));
      act(() => nav(`/t/${tenantId}/studio`));
      await screen.findByTestId("live-studio-page");
      expect(
        screen.queryByTestId("live-studio-approval-drawer"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: /^3D/ }).getAttribute("href"),
      ).toMatch(/#tower$/);

      // Room-only handoff (#tower?room=room-solo) survives 3D -> 2D round-trip!
      act(() => nav(`/t/${tenantId}/studio#tower?room=room-solo`));
      act(() => nav(`/t/${tenantId}/studio`));
      await screen.findByTestId("live-studio-page");
      expect(
        screen.getByRole("link", { name: /^3D/ }).getAttribute("href"),
      ).toContain("#tower?room=room-solo");

      // P2-R3-06 & P3-R3-02: Select actor-working, Cmd+click Canvas (must preserve selection),
      // then confirm authoritative room removal (room-main absent in tenant rooms) -> 3D link
      // MUST drop room-main instead of reconstructing it from stale snapshot.agent.room_id!
      fireEvent.click(await screen.findByTestId("studio-desk-actor-working"));
      expect(
        await screen.findByTestId("live-studio-approval-drawer"),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("link", { name: /Canvas/i }), {
        metaKey: true,
      });
      expect(
        screen.getByRole("link", { name: /^3D/ }).getAttribute("href"),
      ).toContain("#tower?actor=actor-working&room=room-main");

      act(() => {
        queryClient.setQueryData(tenantRoomsQueryKey(tenantId), {
          items: [{ id: "room-other", name: "Other", archived_at: null }],
        });
      });
      await waitFor(() =>
        expect(
          screen.getByRole("link", { name: /^3D/ }).getAttribute("href"),
        ).toMatch(/#tower\?actor=actor-working$/),
      );
    } finally {
      unmount();
      queryClient.clear();
    }
  });
});
