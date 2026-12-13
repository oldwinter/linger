import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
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
    focus_priorities: [
      {
        kind: "goal",
        rank: 1,
        route_path: `/t/${tenantId}/goals?goal=goal_1`,
        status_label: "on_track",
        subtitle: "Contract v2 locked · 50% verified",
        title: "Weekly Local Wiki Synthesis",
      },
    ],
    generated_at: new Date(2026, 11, 9, 8, 0, 0).toISOString(),
    headline: "1 active goal moving forward with 1 host-verified checkpoint.",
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
        summary: "Sunday local synthesis completed with zero cloud tokens.",
        timestamp: "2026-12-09T07:45:00Z",
        title: "Weekly Local Wiki Synthesis · Publish Monday digest",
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
    outcome: "Zero regressions across LingerX desktop and web.",
    owner_actor_id: "act_human",
    progress_percent: 0,
    status: "active",
    tenant_id: tenantId,
    title: "Ship Personal Pulse v1",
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
    suggested_first_step: "Promote to a weekly locked Goal",
    summary: "Synthesize local Wiki notes every Sunday night.",
    tags: ["wiki", "local"],
    tenant_id: tenantId,
    title: "Weekly Local Wiki Digest",
    updated_at: "2026-12-09T07:00:00Z",
    why_now: "Zero cloud token cost via PolyStrata idle queue.",
    ...overrides,
  };
}

afterEach(() => {
  clearToasts();
});

describe("Personal Pulse (Moments, Ideas, Goals)", () => {
  it("resolves local edition slot and editorial date across timezone boundaries", () => {
    // 2026-12-09T18:22:00Z is 2026-12-10 02:22 in Asia/Shanghai (+08:00),
    // even if a UTC server returns edition_slot="evening" and reference_day="2026-12-09".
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

    // Same instant in UTC stays Wednesday Dec 9, Evening Edition.
    expect(resolveLocalEditionSlot(utcInstant, "evening", "UTC")).toBe(
      "evening",
    );
    expect(formatEditorialDate(utcInstant, "2026-12-09", "en-US", "UTC")).toBe(
      "Wednesday, December 9, 2026",
    );

    // Negative offset: 2026-12-10T04:30:00Z is 2026-12-09 20:30 in Los Angeles (-08:00).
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

    // Fallback when generated_at is absent keeps calendar day without UTC shift.
    expect(formatEditorialDate(undefined, "2026-12-10", "en-US")).toBe(
      "Thursday, December 10, 2026",
    );
  });

  it("renders Moments edition, requests local day, expands proof digest, and records Dreaming rule feedback", async () => {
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
    expect(screen.getByText("Morning Edition")).toBeVisible();
    expect(screen.getByText("Vendor invoices -> Tell now")).toBeVisible();
    expect(screen.getByText("sha256:9f3c21ab45de")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Inspect proof" }));
    expect(
      screen.getByText("Verified local digest saved in Library."),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Tell sooner" }));
    await waitFor(() => expect(feedbackSpy).toHaveBeenCalledTimes(1));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(/Updated preference:/i);
    expect(screen.getByRole("button", { name: "Refresh" })).toHaveClass(
      "rounded-lg",
    );
    expect(
      screen.getByRole("button", { name: "Listen to edition" }),
    ).toHaveClass("rounded-lg");
    expect(screen.getByRole("link", { name: "Open Bot FM" })).toHaveClass(
      "rounded-lg",
    );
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

    fireEvent.click(screen.getByRole("button", { name: "Tell sooner" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not save feedback.");
    expect(alert.className).toContain("text-app-danger");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("captures a manual spark, expands evidence, and promotes an Idea to a Goal", async () => {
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

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [],
        summary: {
          achieved: 0,
          active: 0,
          locked_contracts: 0,
          total_checkpoints: 0,
          verified_checkpoints: 0,
        },
      }),
    );

    renderPulseRoute(runtime, `/t/${tenantId}/ideas`);

    expect(await screen.findByText("Weekly Local Wiki Digest")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Distill local signals" }),
    ).toHaveClass("rounded-lg");
    expect(screen.getByRole("button", { name: "Capture spark" })).toHaveClass(
      "rounded-lg",
    );
    expect(
      screen.getByRole("button", { name: "Wiki connection" }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Why now & local evidence" }),
    );
    expect(
      screen.getByText("Zero cloud token cost via PolyStrata idle queue."),
    ).toBeVisible();

    const input = screen.getByPlaceholderText(/Drop a raw spark/i);
    fireEvent.change(input, {
      target: { value: "Automate morning release checklist" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Capture spark" }));
    expect(
      await screen.findByText("Automate morning release checklist"),
    ).toBeVisible();

    const promoteButtons = screen.getAllByRole("button", {
      name: "Promote to Goal",
    });
    fireEvent.click(promoteButtons[0]!);
    expect(await screen.findByText("Promote spark into a Goal")).toBeVisible();
    // Town Select replaces raw <select> for cadence
    expect(
      screen.getByRole("combobox", { name: "Review cadence" }),
    ).toBeVisible();
    const promoteConfirmButton = screen.getByRole("button", {
      name: "Create Goal & link spark",
    });
    expect(promoteConfirmButton).toHaveClass("rounded-lg");
    fireEvent.click(promoteConfirmButton);
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledTimes(1));
  });

  it("confirms Idea deletion with ConfirmDialog, scopes Run with Another Me loading per card, and surfaces failed updates", async () => {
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

    // 1. Clicking delete opens ConfirmDialog without calling DELETE yet
    const deleteButtons = screen.getAllByRole("button", { name: "Delete" });
    fireEvent.click(deleteButtons[0]!);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete spark")).toBeVisible();
    expect(deleteSpy).not.toHaveBeenCalled();

    // Canceling leaves the idea intact
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(deleteSpy).not.toHaveBeenCalled();

    // 2. Scoped loading on "Run with Another Me" spins only the clicked card
    const runButtons = screen.getAllByRole("button", {
      name: "Run with Another Me",
    });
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
    expect(sentPrompts[0]).toContain("Context: Synthesize local Wiki notes");
    expect(sentPrompts[0]).toContain(
      "Suggested first step: Promote to a weekly locked Goal",
    );

    // 3. Failed Incubate mutation surfaces dismissible role="alert" banner
    const incubateButtons = screen.getAllByRole("button", { name: "Incubate" });
    fireEvent.click(incubateButtons[0]!);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not update spark.");
    fireEvent.click(within(alert).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alert")).toBeNull();

    // 4. Confirming deletion in ConfirmDialog deletes the Idea
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]!);
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith("idea_1"));
    await waitFor(() =>
      expect(screen.queryByText("First local spark")).toBeNull(),
    );
  });

  it("verifies a checkpoint with local evidence and unlocks a Host-Owned Goal Contract", async () => {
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

    expect(await screen.findByText("Locked criteria · rev #2")).toBeVisible();
    expect(screen.getByRole("button", { name: "New Goal brief" })).toHaveClass(
      "rounded-lg",
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Verify" })[0]!);
    const proofInput = screen.getByPlaceholderText(
      /Record concrete local proof/i,
    );
    fireEvent.change(proofInput, { target: { value: "All 42 tests green" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Verify & seal proof" }),
    );
    expect(await screen.findByText("sha256:112233445566")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Unlock to edit" }));
    expect(await screen.findByText("Editable · rev #3")).toBeVisible();
    expect(patchBodies).toHaveLength(2);
  });

  it("confirms Goal deletion with ConfirmDialog and preserves checkpoint, evidence, and steer drafts on error", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const deleteSpy = vi.fn();

    let goals: PersonalGoal[] = [
      makeGoal(tenantId, { contract_locked: false, contract_revision: 1 }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: goals,
        summary: {
          achieved: 0,
          active: goals.length,
          locked_contracts: 0,
          total_checkpoints: goals.length,
          verified_checkpoints: 0,
        },
      }),
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      () => teamHubErrorResponse(500, "INTERNAL_ERROR", "Goal patch failed"),
    );

    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () =>
      teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Another Me offline"),
    );

    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      (request) => {
        deleteSpy(request.params.goalId);
        goals = goals.filter((g) => g.id !== request.params.goalId);
        return undefined;
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/goals`);

    expect(await screen.findByText("Editable · rev #1")).toBeVisible();

    // 1. Failed checkpoint add preserves newCheckpointTitle draft
    const checkpointInput = screen.getByPlaceholderText(
      /Add a verifiable acceptance checkpoint/i,
    );
    fireEvent.change(checkpointInput, {
      target: { value: "Verify local backup restore" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not update Goal.",
    );
    expect(checkpointInput).toHaveValue("Verify local backup restore");

    // 2. Failed checkpoint verification preserves open drawer and evidenceInput
    fireEvent.click(screen.getAllByRole("button", { name: "Verify" })[0]!);
    const proofInput = screen.getByPlaceholderText(
      /Record concrete local proof/i,
    );
    fireEvent.change(proofInput, {
      target: { value: "Commit abc123 verified locally" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Verify & seal proof" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not update Goal.",
    );
    expect(proofInput).toBeVisible();
    expect(proofInput).toHaveValue("Commit abc123 verified locally");

    // 3. Failed steer preserves steerInput
    const steerInput = screen.getByPlaceholderText(
      /Send a priority shift, constraint, or check-in prompt/i,
    );
    fireEvent.change(steerInput, {
      target: { value: "Focus on Windows path edge cases first" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send steer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Another Me chat is not ready yet.",
    );
    expect(steerInput).toHaveValue("Focus on Windows path edge cases first");

    // 4. Delete Goal opens ConfirmDialog before calling DELETE
    fireEvent.click(screen.getByRole("button", { name: "Delete Goal" }));
    const dialog = await screen.findByRole("dialog");
    expect(deleteSpy).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(deleteSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete Goal" }));
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Delete Goal" }),
    );
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith("goal_1"));

    // 5. Create Goal modal uses Town Select for Review cadence
    fireEvent.click(
      screen.getAllByRole("button", { name: "New Goal brief" })[0]!,
    );
    const createDialog = await screen.findByRole("dialog");
    expect(
      within(createDialog).getByRole("combobox", { name: "Review cadence" }),
    ).toBeVisible();
  });

  it("renders unified Pulse sub-navigation across Moments, Ideas, and Goals with aria-current and a single local-first pill", async () => {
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

    expect(await screen.findByText("Morning Edition")).toBeVisible();
    const momentsNav = screen.getByRole("navigation", {
      name: "Pulse navigation",
    });
    expect(
      within(momentsNav).getByRole("link", { name: "Moments" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(momentsNav).getByRole("link", { name: "Ideas" }),
    ).not.toHaveAttribute("aria-current");
    expect(
      within(momentsNav).getByRole("link", { name: "Goals" }),
    ).not.toHaveAttribute("aria-current");
    expect(screen.getAllByText("Local-first · Private desk")).toHaveLength(1);

    // ArrowRight / ArrowLeft moves keyboard focus smoothly across Pulse links.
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

    // Clicking Ideas switches cleanly with updated aria-current and single badge.
    fireEvent.click(ideasLink);
    expect(await screen.findByText("Weekly Local Wiki Digest")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Distill local signals" }),
    ).toHaveClass("rounded-lg");
    expect(screen.getByRole("button", { name: "Capture spark" })).toHaveClass(
      "rounded-lg",
    );
    expect(
      screen.getByRole("button", { name: "Wiki connection" }),
    ).toBeVisible();
    const ideasNav = screen.getByRole("navigation", {
      name: "Pulse navigation",
    });
    expect(
      within(ideasNav).getByRole("link", { name: "Ideas" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(ideasNav).getByRole("link", { name: "Moments" }),
    ).not.toHaveAttribute("aria-current");
    expect(screen.getAllByText("Local-first · Private desk")).toHaveLength(1);

    // Clicking Goals switches cleanly with updated aria-current and single badge.
    fireEvent.click(within(ideasNav).getByRole("link", { name: "Goals" }));
    expect(await screen.findByText("Locked criteria · rev #2")).toBeVisible();
    const goalsNav = screen.getByRole("navigation", {
      name: "Pulse navigation",
    });
    expect(
      within(goalsNav).getByRole("link", { name: "Goals" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(goalsNav).getByRole("link", { name: "Ideas" }),
    ).not.toHaveAttribute("aria-current");
    expect(screen.getAllByText("Local-first · Private desk")).toHaveLength(1);
  });

  it("logs quiet Dreaming clues on snooze by default, promotes a permanent rule only on explicit opt-in, and marks edition read", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const feedbackCalls: Array<Record<string, unknown>> = [];
    const seenSpy = vi.fn();

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition =>
        makeMomentsEdition(tenantId, {
          clues_count: 2,
          hidden_count: 1,
          moments: [
            {
              ...makeMomentsEdition(tenantId).moments[0]!,
              is_new: true,
            },
          ],
          new_count: 1,
        }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/seen",
      () => {
        seenSpy();
        return { last_seen_at: "2026-12-09T09:00:00Z" };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (request): PersonalMomentFeedbackResponse => {
        const body = request.body as {
          moment_key?: string;
          promote_to_rule?: boolean;
          rule_text?: string;
        };
        feedbackCalls.push(body);
        if (body.promote_to_rule) {
          return {
            action: "follow_up_later",
            applied_rule_id: "pr_0123456789abcdef0123456789abcdef",
            applied_rule_text: body.rule_text ?? "",
            moment_key: body.moment_key ?? "",
            recorded_clue: true,
            saved_to_pocket_note: false,
            updated_at: "2026-12-09T09:02:00Z",
          };
        }
        return {
          action: "follow_up_later",
          moment_key: body.moment_key ?? "",
          recorded_clue: true,
          saved_to_pocket_note: false,
          snoozed_until: "2026-12-09T17:00:00Z",
          updated_at: "2026-12-09T09:01:00Z",
        };
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/moments`);

    expect(await screen.findByText("New")).toBeVisible();
    expect(
      screen.getByText("2 quiet clues queued for tonight's Dreaming"),
    ).toBeVisible();

    // Mark edition read calls /moments/seen
    fireEvent.click(screen.getByRole("button", { name: "Mark read" }));
    await waitFor(() => expect(seenSpy).toHaveBeenCalledTimes(1));

    // Default Follow up later snoozes + logs clue WITHOUT promoting a permanent rule
    fireEvent.click(screen.getByRole("button", { name: "Follow up later" }));
    await waitFor(() => expect(feedbackCalls).toHaveLength(1));
    expect(feedbackCalls[0]?.promote_to_rule).toBe(false);
    expect(await screen.findByRole("status")).toHaveTextContent(
      /Snoozed for 8h/i,
    );

    // Explicit opt-in saves a general permanent rule
    fireEvent.click(
      screen.getByRole("button", { name: "Save as permanent rule" }),
    );
    const ruleInput = screen.getByPlaceholderText(/General rule/i);
    fireEvent.change(ruleInput, {
      target: { value: "Weekly synthesis updates -> Hold until evening" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    await waitFor(() => expect(feedbackCalls).toHaveLength(2));
    expect(feedbackCalls[1]?.promote_to_rule).toBe(true);
    expect(feedbackCalls[1]?.rule_text).toBe(
      "Weekly synthesis updates -> Hold until evening",
    );
  });

  it("renders rich linked Work Items, ready-to-verify evidence pre-fill, health reason, unlocked brief edit, and atomic spawn on Goals", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const spawnCalls: Array<Record<string, unknown>> = [];
    const patchCalls: Array<Record<string, unknown>> = [];

    let goal = makeGoal(tenantId, {
      checkpoints: [
        {
          id: "cp_ready",
          kind: "work_item",
          linked_work_item: {
            id: "wi_done_42",
            kind: "issue",
            number: 42,
            priority: "high",
            resolution: "completed",
            state: "resolved",
            title: "Ship telemetry alert",
            updated_at: "2026-12-09T08:00:00Z",
          },
          ready_to_verify: true,
          title: "Deliver telemetry alert",
          verified: false,
          work_item_id: "wi_done_42",
        },
      ],
      contract_locked: false,
      contract_revision: 1,
      health: "waiting_on_you",
      health_reason: "checkpoint_ready_to_verify",
      linked_work_item_ids: ["wi_done_42"],
      linked_work_items: [
        {
          id: "wi_done_42",
          kind: "issue",
          number: 42,
          priority: "high",
          resolution: "completed",
          state: "resolved",
          title: "Ship telemetry alert",
          updated_at: "2026-12-09T08:00:00Z",
        },
      ],
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [goal],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 1,
          verified_checkpoints: 0,
        },
      }),
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      (request): PersonalGoal => {
        const body = request.body as Record<string, unknown>;
        patchCalls.push(body);
        if (typeof body.title === "string") {
          goal = { ...goal, title: body.title };
        }
        return goal;
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}/spawn-work-item",
      (request) => {
        spawnCalls.push(request.body as Record<string, unknown>);
        return {
          goal,
          work_item: {
            id: "wi_new_99",
            kind: "issue",
            number: 99,
            priority: "medium",
            state: "open",
            title: "Advance goal: Ship Personal Pulse v2",
            updated_at: "2026-12-09T09:00:00Z",
          },
        };
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/goals`);

    expect(
      await screen.findByText(
        "A linked task completed — ready to verify and seal proof",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("Task #42 completed — click Verify to seal proof"),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "View in Tasks" })).toHaveAttribute(
      "href",
      `/t/${tenantId}/dashboard?goal=goal_1`,
    );

    // Clicking Verify pre-fills evidence input with completed task info
    fireEvent.click(screen.getAllByRole("button", { name: "Verify" })[0]!);
    expect(
      screen.getByPlaceholderText(/Record concrete local proof/i),
    ).toHaveValue("Completed task #42: Ship telemetry alert");

    // Unlocked brief edit updates title
    fireEvent.click(screen.getByRole("button", { name: "Edit brief" }));
    const titleInput = screen.getByLabelText("Goal title");
    fireEvent.change(titleInput, {
      target: { value: "Ship Personal Pulse v2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]?.title).toBe("Ship Personal Pulse v2");

    // Atomic spawn calls the dedicated server endpoint
    fireEvent.click(
      screen.getByRole("button", { name: "Spawn Work Item for Goal" }),
    );
    await waitFor(() => expect(spawnCalls).toHaveLength(1));
    expect(spawnCalls[0]?.assign_another_me).toBe(true);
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
});
