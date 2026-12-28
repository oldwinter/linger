import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import pulseV2Zh from "@/i18n/locales/lingerx/personal-pulse-v2.zh-CN.json";
import uxA11yW2Zh from "@/i18n/locales/lingerx/ux-a11y-w2.zh-CN.json";
import { dayKey } from "@/lib/date-format";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { GoalsPage } from "./goals-page";
import { IdeasPage } from "./ideas-page";
import { MomentsPage } from "./moments-page";
import { formatEditorialDate, resolveLocalEditionSlot } from "./moments-time";
import type {
  PersonalGoal,
  PersonalGoalListResponse,
  PersonalIdea,
  PersonalIdeaListResponse,
  PersonalMomentFeedbackResponse,
  PersonalMomentsEdition,
  PromotePersonalIdeaResponse,
} from "./queries";

function seedPulseAuth(
  queryClient: QueryClient,
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  queryClient.setQueryData(teamHubSessionQueryKey, {
    account_id: runtime.seed.identity.account.id,
    created_at: "2026-12-27T00:00:00Z",
    expires_at: "2027-01-27T00:00:00Z",
    id: "sess_test_default",
    identity: runtime.seed.identity,
  });
  queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
}

function renderPulseRoute(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialPath: string,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  seedPulseAuth(queryClient, runtime);
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
            <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
            <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function makeMomentsEdition(
  tenantId: string,
  overrides: Partial<PersonalMomentsEdition> = {},
): PersonalMomentsEdition {
  return {
    dreaming_rules: [
      {
        id: "rule_1",
        source: "learned",
        status: "active",
        text: "Vendor invoices -> Tell now",
      },
    ],
    edition_slot: "morning",
    focus_priorities: [],
    generated_at: new Date(2026, 11, 9, 8, 0, 0).toISOString(),
    headline: "1 active goal moving forward cleanly today.",
    locale: "en",
    metrics: {
      active_goals: 1,
      active_proactive_rules: 1,
      completed_work_items: 4,
      fresh_ideas: 3,
      locked_contracts: 1,
      verified_checkpoints: 1,
    },
    moments: [
      {
        category: "goal_proof",
        evidence_refs: [
          {
            date: "2026-12-09",
            kind: "wiki_page",
            label: "Monday digest",
            ref: "wiki_1",
          },
        ],
        key: "goal_cp:goal_1:cp_1",
        kind: "goal_checkpoint",
        proof: {
          detail: "Verified local digest saved in Library.",
          digest: "sha256:9f3c21ab45de",
          label: "Contract rev #2",
          status: "verified",
        },
        route_path: `/t/${tenantId}/goals?goal=goal_1`,
        source_label: "Goal Contract",
        summary: "Sunday local synthesis completed smoothly.",
        timestamp: "2026-12-09T07:45:00Z",
        title: "Weekly Local Wiki Synthesis · Publish Monday digest",
        topic_signature: "topic:weekly_wiki",
      },
    ],
    reference_day: "2026-12-09",
    summary_narration: "Good morning. You have 1 active goal.",
    ...overrides,
  };
}

function makeGoal(
  tenantId: string,
  overrides: Partial<PersonalGoal> = {},
): PersonalGoal {
  return {
    boundaries: {
      quiet_hours: "22:00 – 08:00 local",
      write_policy: "Draft locally; ask before sending externally",
    },
    cadence: "weekly",
    checkpoints: [
      {
        id: "cp_1",
        kind: "local_evidence",
        title: "Run local integration check",
        verified: false,
      },
    ],
    contract_locked: true,
    contract_revision: 2,
    created_at: "2026-12-09T07:00:00Z",
    health: "on_track",
    id: "goal_1",
    linked_work_item_ids: [],
    next_step_nudge:
      "Review the integration check results with your assistant.",
    outcome: "Zero regressions across LingerX desktop and web.",
    owner_actor_id: "act_human",
    progress_percent: 0,
    status: "active",
    tenant_id: tenantId,
    title: "Ship Personal Pulse v2",
    updated_at: "2026-12-09T07:00:00Z",
    ...overrides,
  };
}

function makeIdea(
  tenantId: string,
  overrides: Partial<PersonalIdea> = {},
): PersonalIdea {
  return {
    confidence: 92,
    created_at: "2026-12-09T07:00:00Z",
    evidence: [
      {
        date: "2026-12-08",
        kind: "wiki",
        label: "Personal Wiki · Sunday notes",
      },
    ],
    id: "idea_1",
    origin_kind: "wiki_collision",
    owner_actor_id: "act_human",
    status: "fresh",
    suggested_first_step: "Draft a weekly summary note",
    suggestion_category: "wiki_gap",
    summary: "Synthesize local Wiki notes every Sunday night.",
    tags: ["wiki", "local"],
    tenant_id: tenantId,
    title: "Weekly Local Wiki Digest",
    updated_at: "2026-12-09T07:00:00Z",
    why_now: "Several recent notes connect directly to this topic.",
    ...overrides,
  };
}

afterEach(() => {
  clearToasts();
  resetLanguageForTest();
});

describe("Personal Pulse (Moments, Ideas, Goals)", () => {
  it("resolves local edition slot and editorial date across timezone boundaries", () => {
    const utcInstant = "2026-12-09T18:22:00Z";

    expect(
      resolveLocalEditionSlot(utcInstant, "evening", "Asia/Shanghai"),
    ).toBe("late");
    expect(
      formatEditorialDate(utcInstant, "2026-12-09", "en-US", "Asia/Shanghai"),
    ).toBe("Thursday, December 10, 2026");

    const expectedZhShanghai = new Intl.DateTimeFormat("zh-CN", {
      day: "numeric",
      month: "long",
      timeZone: "Asia/Shanghai",
      weekday: "long",
      year: "numeric",
    }).format(new Date(utcInstant));
    expect(
      formatEditorialDate(utcInstant, "2026-12-09", "zh-CN", "Asia/Shanghai"),
    ).toBe(expectedZhShanghai);
    expect(expectedZhShanghai).toContain("10");

    expect(resolveLocalEditionSlot(utcInstant, "evening", "UTC")).toBe(
      "evening",
    );
    expect(formatEditorialDate(utcInstant, "2026-12-09", "en-US", "UTC")).toBe(
      "Wednesday, December 9, 2026",
    );

    expect(
      resolveLocalEditionSlot(
        "2026-12-10T04:30:00Z",
        "late",
        "America/Los_Angeles",
      ),
    ).toBe("evening");
    expect(
      formatEditorialDate(
        "2026-12-10T04:30:00Z",
        "2026-12-10",
        "en-US",
        "America/Los_Angeles",
      ),
    ).toBe("Wednesday, December 9, 2026");

    expect(formatEditorialDate(undefined, "2026-12-10", "en-US")).toBe(
      "Thursday, December 10, 2026",
    );
  });

  it("renders Moments edition, requests local day, expands source evidence without exposing raw sha256, and records feedback", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const feedbackSpy = vi.fn();
    let capturedDay: string | null = null;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (request): PersonalMomentsEdition => {
        capturedDay = request.query.get("day");
        return makeMomentsEdition(tenantId);
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (request): PersonalMomentFeedbackResponse => {
        feedbackSpy(request.body);
        return {
          action: "tell_sooner",
          applied_rule_id: "rule_2",
          applied_rule_text: "Weekly Local Wiki Synthesis -> Tell now",
          moment_key: "goal_cp:goal_1:cp_1",
          saved_to_pocket_note: false,
          updated_at: "2026-12-09T08:05:00Z",
        };
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/moments`);

    expect(
      await screen.findByRole("heading", {
        name: /1 active goal moving forward/i,
      }),
    ).toBeVisible();
    expect(capturedDay).toBe(dayKey(new Date()));
    expect(screen.getByText("Morning brief")).toBeVisible();
    expect(screen.queryByText("sha256:9f3c21ab45de")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "1 source" }));
    expect(screen.getByText(/Monday digest · 2026-12-09/)).toBeVisible();
    expect(screen.queryByText("sha256:9f3c21ab45de")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: /More options for Weekly Local Wiki Synthesis/i,
      }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Tell me sooner next time" }),
    );
    await waitFor(() => expect(feedbackSpy).toHaveBeenCalledTimes(1));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(/Updated preference:/i);
    expect(screen.getByTestId("moments-refresh-btn")).toHaveClass("rounded-lg");
    expect(
      screen.getByRole("button", { name: "Listen to edition" }),
    ).toHaveClass("rounded-lg");
    expect(screen.queryByRole("link", { name: "Open Bot FM" })).toBeNull();
  });

  it("uses singular grammar for 1 pending Needs You item and renders error alert on failed Moments feedback", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition => makeMomentsEdition(tenantId),
    );

    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: { needs_you: 1, snoozed: 0, waiting: 0 },
      decisions: [],
      generated_at: "2026-12-09T08:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    }));

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      () => teamHubErrorResponse(500, "INTERNAL_ERROR", "Feedback store down"),
    );

    renderPulseRoute(runtime, `/t/${tenantId}/moments`);

    expect(
      await screen.findByText("1 item needs approval or a decision"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Review in Action Center" }),
    ).toHaveClass("rounded-lg");

    fireEvent.click(screen.getByTestId("moment-less-like-this"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not save feedback.");
    expect(alert.className).toContain("text-app-danger");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("captures a manual idea, expands sources, and 1-click promotes an Idea to a Goal", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const promoteSpy = vi.fn();

    let ideas: PersonalIdea[] = [makeIdea(tenantId)];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: {
          dismissed: 0,
          fresh: ideas.filter((i) => i.status === "fresh").length,
          incubating: 0,
          promoted: ideas.filter((i) => i.status === "promoted").length,
        },
        items: ideas,
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (request): PersonalIdea => {
        const body = request.body as { title: string };
        const created: PersonalIdea = {
          ...ideas[0]!,
          id: "idea_2",
          origin_kind: "manual",
          suggestion_category: "manual",
          title: body.title,
        };
        ideas = [created, ...ideas];
        return created;
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
      (request): PromotePersonalIdeaResponse => {
        promoteSpy(request.body);
        return {
          goal: makeGoal(tenantId, {
            checkpoints: [],
            contract_revision: 1,
            id: "goal_promoted_1",
            outcome: "Synthesize local Wiki notes every Sunday night.",
            source_idea_id: "idea_1",
            title: "Weekly Local Wiki Digest",
          }),
          idea: {
            ...ideas[0]!,
            promoted_goal_id: "goal_promoted_1",
            status: "promoted",
          },
        };
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/ideas`);

    expect(await screen.findByText("Weekly Local Wiki Digest")).toBeVisible();
    expect(screen.getByTestId("ideas-distill-btn")).toHaveClass("rounded-lg");
    expect(screen.getByTestId("ideas-capture-submit")).toHaveClass(
      "rounded-lg",
    );

    fireEvent.click(
      screen.getByRole("button", { name: /^Show why now for idea:/ }),
    );
    expect(screen.getByText(/Personal Wiki · Sunday notes/)).toBeVisible();

    const input = screen.getByTestId("ideas-capture-input");
    fireEvent.change(input, {
      target: { value: "Automate morning release checklist" },
    });
    fireEvent.click(screen.getByTestId("ideas-capture-submit"));
    expect(
      await screen.findByText("Automate morning release checklist"),
    ).toBeVisible();

    const promoteButtons = screen.getAllByTestId("idea-promote-btn");
    fireEvent.click(promoteButtons[0]!);
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByRole("link", { name: "View goal" }),
    ).toBeVisible();
  });

  it("confirms Idea deletion with ConfirmDialog, scopes delegate loading per card, and surfaces failed dismiss", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const deleteSpy = vi.fn();

    let ideas: PersonalIdea[] = [
      makeIdea(tenantId, { id: "idea_1", title: "First local spark" }),
      makeIdea(tenantId, { id: "idea_2", title: "Second local spark" }),
    ];

    let resolveAnotherMe!: (value: { room_id: string }) => void;
    const deferredAnotherMe = new Promise<{ room_id: string }>((resolve) => {
      resolveAnotherMe = resolve;
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: {
          dismissed: 0,
          fresh: ideas.length,
          incubating: 0,
          promoted: 0,
        },
        items: ideas,
      }),
    );

    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      (request) => {
        deleteSpy(request.params.ideaId);
        ideas = ideas.filter((item) => item.id !== request.params.ideaId);
        return undefined;
      },
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      () => teamHubErrorResponse(500, "INTERNAL_ERROR", "Update failed"),
    );

    const sentPrompts: string[] = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/another-me",
      () => deferredAnotherMe,
    );
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", (request) => {
      const body = request.body as { raw_message?: string };
      sentPrompts.push(body.raw_message ?? "");
      return { id: "msg_1" };
    });

    renderPulseRoute(runtime, `/t/${tenantId}/ideas`);

    expect(await screen.findByText("First local spark")).toBeVisible();
    expect(screen.getByText("Second local spark")).toBeVisible();

    const deleteButtons = screen.getAllByRole("button", {
      name: /^Delete idea:/,
    });
    fireEvent.click(deleteButtons[0]!);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete spark")).toBeVisible();
    expect(deleteSpy).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(deleteSpy).not.toHaveBeenCalled();

    const runButtons = screen.getAllByTestId("idea-delegate-btn");
    fireEvent.click(runButtons[0]!);
    await waitFor(() =>
      expect(runButtons[0]!).toHaveAttribute("aria-busy", "true"),
    );
    expect(runButtons[1]!).not.toHaveAttribute("aria-busy", "true");

    resolveAnotherMe({ room_id: "room_another_me" });
    await waitFor(() =>
      expect(runButtons[0]!).not.toHaveAttribute("aria-busy", "true"),
    );
    expect(sentPrompts[0]).toContain("Title: First local spark");

    const dismissButtons = screen.getAllByTestId("idea-dismiss-btn");
    fireEvent.click(dismissButtons[0]!);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not update spark.");
    fireEvent.click(within(alert).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(
      screen.getAllByRole("button", { name: /^Delete idea:/ })[0]!,
    );
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith("idea_1"));
    await waitFor(() =>
      expect(screen.queryByText("First local spark")).toBeNull(),
    );
  });

  it("verifies a step and unlocks constraints inside collapsed GoalAdvancedConstraints", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const patchBodies: unknown[] = [];

    let goal = makeGoal(tenantId);

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [goal],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: goal.contract_locked ? 1 : 0,
          total_checkpoints: 1,
          verified_checkpoints: goal.checkpoints[0]!.verified ? 1 : 0,
        },
      }),
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      (request): PersonalGoal => {
        const body = request.body as Record<string, unknown>;
        patchBodies.push(body);
        if (typeof body.contract_locked === "boolean") {
          goal = {
            ...goal,
            contract_locked: body.contract_locked,
            contract_revision: goal.contract_revision + 1,
          };
        }
        if (body.checkpoint_verification) {
          goal = {
            ...goal,
            checkpoints: [
              {
                ...goal.checkpoints[0]!,
                evidence_digest: "sha256:112233445566",
                evidence_note: "All 42 tests green",
                verified: true,
              },
            ],
            progress_percent: 100,
          };
        }
        return goal;
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/goals`);

    expect(
      await screen.findByTestId("goal-advanced-constraints-toggle"),
    ).toBeVisible();
    // Digest is hidden by default until Advanced constraints is expanded
    expect(screen.queryByText("sha256:112233445566")).toBeNull();

    // Expand advanced constraints and verify checkpoint with note
    fireEvent.click(screen.getByTestId("goal-advanced-constraints-toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Mark checked" }));
    const proofInput = screen.getByPlaceholderText(
      /Optional note on how this step was checked/i,
    );
    fireEvent.change(proofInput, { target: { value: "All 42 tests green" } });
    fireEvent.click(screen.getByRole("button", { name: "Mark checked" }));
    expect(await screen.findByText("sha256:112233445566")).toBeVisible();

    // Unlock constraints
    fireEvent.click(screen.getByTestId("goal-advanced-lock-toggle"));
    await waitFor(() => expect(patchBodies).toHaveLength(2));
  });

  it("renders unified Pulse sub-navigation across Moments, Ideas, and Goals with aria-current and NO localFirstBadge", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition => makeMomentsEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [makeIdea(tenantId)],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [makeGoal(tenantId)],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 1,
          total_checkpoints: 1,
          verified_checkpoints: 0,
        },
      }),
    );

    renderPulseRoute(runtime, `/t/${tenantId}/moments`);

    expect(await screen.findByText("Morning brief")).toBeVisible();
    const momentsNav = screen.getByRole("navigation", {
      name: "Pulse navigation",
    });
    expect(
      within(momentsNav).getByRole("link", { name: "Moments" }),
    ).toHaveAttribute("aria-current", "page");
    expect(screen.queryByText(/Local-first/i)).toBeNull();

    const momentsLink = within(momentsNav).getByRole("link", {
      name: "Moments",
    });
    const ideasLink = within(momentsNav).getByRole("link", { name: "Ideas" });
    const goalsLink = within(momentsNav).getByRole("link", { name: "Goals" });
    momentsLink.focus();
    fireEvent.keyDown(momentsLink, { key: "ArrowRight" });
    expect(ideasLink).toHaveFocus();
    fireEvent.keyDown(ideasLink, { key: "ArrowRight" });
    expect(goalsLink).toHaveFocus();
    fireEvent.keyDown(goalsLink, { key: "ArrowLeft" });
    expect(ideasLink).toHaveFocus();

    fireEvent.click(ideasLink);
    expect(await screen.findByText("Weekly Local Wiki Digest")).toBeVisible();
    expect(screen.queryByText(/Local-first/i)).toBeNull();

    const ideasNav = screen.getByRole("navigation", {
      name: "Pulse navigation",
    });
    fireEvent.click(within(ideasNav).getByRole("link", { name: "Goals" }));
    expect(
      (
        await screen.findAllByRole("heading", {
          name: "Ship Personal Pulse v2",
        })
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/Local-first/i)).toBeNull();
  });

  it("clamps out-of-range and non-finite goal progress_percent values to 0..100 (#932)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const overGoal = makeGoal(tenantId, {
      id: "goal_over",
      progress_percent: 165,
      title: "Over 100 Goal",
    });
    const negativeGoal = makeGoal(tenantId, {
      id: "goal_neg",
      progress_percent: -25,
      title: "Negative Goal",
    });
    const nanGoal = makeGoal(tenantId, {
      id: "goal_nan",
      progress_percent: Number.NaN,
      title: "Invalid Progress Goal",
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [overGoal, negativeGoal, nanGoal],
        summary: {
          achieved: 0,
          active: 3,
          locked_contracts: 0,
          total_checkpoints: 0,
          verified_checkpoints: 0,
        },
      }),
    );

    renderPulseRoute(runtime, `/t/${tenantId}/goals`);

    const overButton = await screen.findByRole("button", {
      name: /Over 100 Goal/,
    });
    const negButton = screen.getByRole("button", { name: /Negative Goal/ });
    const nanButton = screen.getByRole("button", {
      name: /Invalid Progress Goal/,
    });

    expect(within(overButton).getByText("100%")).toBeVisible();
    expect(
      overButton.querySelector<HTMLElement>('[style*="width"]')?.style.width,
    ).toBe("100%");

    expect(within(negButton).getByText("0%")).toBeVisible();
    expect(
      negButton.querySelector<HTMLElement>('[style*="width"]')?.style.width,
    ).toBe("0%");

    expect(within(nanButton).getByText("0%")).toBeVisible();
    expect(
      nanButton.querySelector<HTMLElement>('[style*="width"]')?.style.width,
    ).toBe("0%");
  });

  it("propagates zh-CN locale, Accept-Language, tz_offset_minutes, and refresh=false/true on Moments", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const calls: {
      acceptLanguage: string | null;
      locale: string | null;
      refresh: string | null;
      tzOffset: string | null;
    }[] = [];

    const zhHeadline =
      "\u4eca\u5929\u6700\u503c\u5f97\u5148\u770b\u4e00\u4ef6\u4e8b";
    const zhHighlight =
      "\u91cd\u70b9\uff1a\u5b8c\u6210\u4e2d\u6587\u63a8\u8350\u9a8c\u6536";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (request): PersonalMomentsEdition => {
        calls.push({
          acceptLanguage: request.request.headers.get("accept-language"),
          locale: request.query.get("locale"),
          refresh: request.query.get("refresh"),
          tzOffset: request.query.get("tz_offset_minutes"),
        });
        return makeMomentsEdition(tenantId, {
          headline: zhHeadline,
          highlights: [zhHighlight],
          locale: "zh-CN",
          synthesis_mode: "llm",
        });
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/moments`);

    expect(
      await screen.findByRole("heading", { level: 1, name: zhHeadline }),
    ).toBeVisible();
    expect(screen.getByText(zhHighlight)).toBeVisible();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0]?.locale).toBe("zh-CN");
    expect(calls[0]?.acceptLanguage).toBe("zh-CN");
    expect(Number.isFinite(Number(calls[0]?.tzOffset))).toBe(true);
    expect(calls[0]?.refresh).toBe("false");

    fireEvent.click(screen.getByTestId("moments-refresh-btn"));
    await waitFor(() =>
      expect(calls.some((c) => c.refresh === "true")).toBe(true),
    );
    const refreshCall = calls.find((c) => c.refresh === "true");
    expect(refreshCall?.locale).toBe("zh-CN");
  });

  it("sends locale and force_refresh on Ideas distill with clean human count (no scanned sources debug text) and links conversation evidence", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let capturedBody: Record<string, unknown> | undefined;
    const v2Zh = pulseV2Zh.personalPulseV2Lingerx;

    const zhIdeaTitle = "\u4f18\u5316\u4e2d\u6587\u805a\u7c7b\u63a8\u8350";
    const zhEvidenceLabel = "\u5bf9\u8bdd \u00b7 \u4ea7\u54c1\u8ba8\u8bba";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [
          makeIdea(tenantId, {
            evidence: [
              {
                date: "2026-12-20",
                kind: "conversation",
                label: zhEvidenceLabel,
                ref: "room_cn_1",
              },
            ],
            id: "idea_cn_1",
            locale: "zh-CN",
            title: zhIdeaTitle,
          }),
        ],
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/distill",
      (request) => {
        capturedBody = request.body as Record<string, unknown> | undefined;
        return {
          counts: { dismissed: 0, fresh: 2, incubating: 0, promoted: 0 },
          created_count: 2,
          items: [],
          locale: "zh-CN",
          scanned_sources: ["conversations", "wiki_proposals", "automations"],
          synthesis_mode: "deterministic" as const,
          updated_count: 0,
        };
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/ideas`);

    expect(await screen.findByText(zhIdeaTitle)).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: uxA11yW2Zh.uxA11yW2.expandIdeaEvidenceTarget.replace(
          "{title}",
          zhIdeaTitle,
        ),
      }),
    );
    const evLink = screen.getByRole("link", { name: /2026-12-20/ });
    expect(evLink).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room_cn_1/chat`,
    );

    fireEvent.click(screen.getByTestId("ideas-distill-btn"));
    await waitFor(() => expect(capturedBody).toBeDefined());
    expect(capturedBody?.locale).toBe("zh-CN");
    expect(capturedBody?.force_refresh).toBe(true);

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      v2Zh.ideasDistillCreated.other.replace("{count}", "2"),
    );
    // Must not leak internal scanned_sources debug names
    expect(status).not.toHaveTextContent("conversations");
  });

  it("renders workspace Goal recommendations and 1-click adopts Idea-backed recommendation with locale", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let capturedGoalsLocale: string | null = null;
    let promoteBody: Record<string, unknown> | undefined;

    const zhRecTitle = "\u5b8c\u6210\u53d1\u5e03\u524d\u4e2d\u6587\u9a8c\u6536";
    const zhRecRationale =
      "\u6765\u81ea\u8fd1\u671f\u70b9\u5b50\u4e0e\u5f85\u529e\u4efb\u52a1\u4ea4\u53c9\u5370\u8bc1";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (request): PersonalGoalListResponse => {
        capturedGoalsLocale = request.query.get("locale");
        return {
          items: [makeGoal(tenantId, { id: "goal_cn_1" })],
          locale: "zh-CN",
          recommendations: [
            {
              cadence: "weekly",
              checkpoints: ["\u5b8c\u6210\u9996\u8f6e\u9a8c\u6536"],
              confidence: 88,
              evidence: [
                {
                  kind: "idea",
                  label: "\u70b9\u5b50 \u00b7 \u4e2d\u6587\u63a8\u8350",
                },
              ],
              outcome:
                "\u786e\u4fdd\u4e09\u5927\u6a21\u5757\u7a33\u5b9a\u53ef\u7528",
              rationale: zhRecRationale,
              source_idea_id: "idea_rec_1",
              source_key: "rec:idea:idea_rec_1",
              title: zhRecTitle,
            },
          ],
          summary: {
            achieved: 0,
            active: 1,
            locked_contracts: 1,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
          synthesis_mode: "llm",
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
      (request): PromotePersonalIdeaResponse => {
        promoteBody = request.body as Record<string, unknown> | undefined;
        return {
          goal: makeGoal(tenantId, {
            id: "goal_promoted_1",
            source_idea_id: "idea_rec_1",
            title: zhRecTitle,
          }),
          idea: makeIdea(tenantId, {
            id: "idea_rec_1",
            promoted_goal_id: "goal_promoted_1",
            status: "promoted",
          }),
        };
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/goals`);

    expect(await screen.findByText(zhRecTitle)).toBeVisible();
    expect(capturedGoalsLocale).toBe("zh-CN");
    expect(screen.getByText(zhRecRationale)).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: uxA11yW2Zh.uxA11yW2.adoptGoalRecommendationTarget.replace(
          "{title}",
          zhRecTitle,
        ),
      }),
    );
    await waitFor(() => expect(promoteBody).toBeDefined());
    expect(promoteBody?.locale).toBe("zh-CN");
    expect(promoteBody?.title).toBe(zhRecTitle);
  });

  it("P3-1: preserves Goals tab fallback counts across All -> Completed -> Paused -> In progress mutations and tenant switches under StrictMode when server omits summary", async () => {
    const runtime = createTestTeamHubRuntime();
    const storeByTenant = new Map<string, PersonalGoal[]>([
      [
        "tenant-a",
        [
          makeGoal("tenant-a", {
            checkpoints: [
              { id: "cp_a1", kind: "manual", title: "Step 1", verified: true },
              { id: "cp_a2", kind: "manual", title: "Step 2", verified: false },
            ],
            contract_locked: true,
            id: "goal_a1",
            status: "active",
            title: "Active Goal A1",
          }),
          makeGoal("tenant-a", {
            checkpoints: [
              { id: "cp_a3", kind: "manual", title: "Step 3", verified: false },
            ],
            contract_locked: false,
            id: "goal_a2",
            status: "active",
            title: "Active Goal A2",
          }),
          makeGoal("tenant-a", {
            checkpoints: [
              { id: "cp_a4", kind: "manual", title: "Done 1", verified: true },
              { id: "cp_a5", kind: "manual", title: "Done 2", verified: true },
            ],
            contract_locked: true,
            id: "goal_a3",
            status: "achieved",
            title: "Achieved Goal A3",
          }),
        ],
      ],
      [
        "tenant-b",
        [
          makeGoal("tenant-b", {
            checkpoints: [
              {
                id: "cp_b1",
                kind: "manual",
                title: "Beta step",
                verified: false,
              },
            ],
            contract_locked: false,
            id: "goal_b1",
            status: "active",
            title: "Active Goal B1",
          }),
        ],
      ],
    ]);

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (request): PersonalGoalListResponse => {
        const currentTenant = request.params.tenantId!;
        const statusParam = request.query.get("status") ?? "all";
        const allGoals = storeByTenant.get(currentTenant) ?? [];
        const items =
          statusParam === "all"
            ? allGoals
            : allGoals.filter((goal) => goal.status === statusParam);
        return {
          items,
          summary: {
            achieved: 0,
            active: 0,
            locked_contracts: 0,
            total_checkpoints: 0,
            verified_checkpoints: 0,
          },
        };
      },
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      (request): PersonalGoal => {
        const currentTenant = request.params.tenantId!;
        const body = request.body as { status?: PersonalGoal["status"] };
        const list = storeByTenant.get(currentTenant) ?? [];
        const idx = list.findIndex((goal) => goal.id === request.params.goalId);
        const existing = list[idx]!;
        const updated: PersonalGoal = {
          ...existing,
          status: body.status ?? existing.status,
        };
        list[idx] = updated;
        return updated;
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedPulseAuth(queryClient, runtime);
    const router = createMemoryRouter(
      [{ element: <GoalsPage />, path: "/t/:tenantId/goals" }],
      { initialEntries: ["/t/tenant-a/goals"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // Switch to All to establish full baseline.
    fireEvent.click(await screen.findByRole("tab", { name: "All" }));
    expect(
      await screen.findByRole("tab", { name: "In progress (2)" }),
    ).toBeVisible();
    expect(screen.getByRole("tab", { name: "Completed (1)" })).toBeVisible();

    // Switch to Completed (API returns only 1 achieved goal with all-zero summary).
    fireEvent.click(screen.getByRole("tab", { name: "Completed (1)" }));
    expect(
      (await screen.findAllByRole("heading", { name: "Achieved Goal A3" }))
        .length,
    ).toBeGreaterThan(0);
    expect(screen.getByRole("tab", { name: "In progress (2)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Completed (1)" })).toBeVisible();

    // Switch to empty Paused tab — In progress (2) and Completed (1) must stay intact.
    fireEvent.click(screen.getByRole("tab", { name: "Paused" }));
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "In progress (2)" }),
      ).toBeVisible();
      expect(screen.getByRole("tab", { name: "Completed (1)" })).toBeVisible();
    });

    // Switch to In progress and pause one active goal — baseline updates cleanly.
    fireEvent.click(screen.getByRole("tab", { name: "In progress (2)" }));
    expect(
      (await screen.findAllByRole("heading", { name: "Active Goal A1" }))
        .length,
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "In progress (1)" }),
      ).toBeVisible();
      expect(screen.getByRole("tab", { name: "Completed (1)" })).toBeVisible();
    });

    // Switch tenant and confirm tenant-a counts do not leak into tenant-b.
    await act(async () => {
      await router.navigate("/t/tenant-b/goals");
    });
    expect(
      (await screen.findAllByRole("heading", { name: "Active Goal B1" }))
        .length,
    ).toBeGreaterThan(0);
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "In progress (1)" }),
      ).toBeVisible();
      expect(screen.getByRole("tab", { name: "Completed" })).toBeVisible();
    });
  });
});
