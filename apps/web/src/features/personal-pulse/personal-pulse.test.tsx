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
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxA11yW2Zh from "@/i18n/locales/lingerx/ux-a11y-w2.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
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
  resetLanguageForTest();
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
    // Raw sha256 digest stays hidden from the collapsed card face until proof is expanded.
    expect(screen.queryByText("sha256:9f3c21ab45de")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Inspect proof" }));
    expect(
      screen.getByText("Verified local digest saved in Library."),
    ).toBeVisible();
    expect(screen.getByText("sha256:9f3c21ab45de")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Preference evolution" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Tell sooner" }));
    await waitFor(() => expect(feedbackSpy).toHaveBeenCalledTimes(1));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(/Updated preference:/i);
    expect(screen.getByRole("button", { name: "Refresh" })).toHaveClass(
      "rounded-lg",
    );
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

    fireEvent.click(
      screen.getByRole("button", { name: "Preference evolution" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Tell sooner" }));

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
    expect(screen.getByRole("combobox", { name: "All sources" })).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: /^Show why now for idea:/ }),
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
      name: /^Promote idea to goal:/,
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
    const deleteButtons = screen.getAllByRole("button", {
      name: /^Delete idea:/,
    });
    fireEvent.click(deleteButtons[0]!);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete spark")).toBeVisible();
    expect(deleteSpy).not.toHaveBeenCalled();

    // Canceling leaves the idea intact
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(deleteSpy).not.toHaveBeenCalled();

    // 2. Scoped loading on "Run with Another Me" spins only the clicked card
    const runButtons = screen.getAllByRole("button", {
      name: /^Run idea with Another Me:/,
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
    const incubateButtons = screen.getAllByRole("button", {
      name: /^Incubate idea:/,
    });
    fireEvent.click(incubateButtons[0]!);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not update spark.");
    fireEvent.click(within(alert).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alert")).toBeNull();

    // 4. Confirming deletion in ConfirmDialog deletes the Idea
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

    fireEvent.click(
      screen.getAllByRole("button", { name: /^Verify checkpoint:/ })[0]!,
    );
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
    fireEvent.click(
      screen.getAllByRole("button", { name: /^Verify checkpoint:/ })[0]!,
    );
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
    expect(screen.getByRole("combobox", { name: "All sources" })).toBeVisible();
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
    fireEvent.click(
      screen.getByRole("button", { name: "Preference evolution" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Follow up later" }));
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
    fireEvent.click(
      screen.getAllByRole("button", { name: /^Verify checkpoint:/ })[0]!,
    );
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

  it("propagates zh-CN locale, Accept-Language, tz_offset_minutes, and refresh=true on Moments and renders localized headline & highlights", async () => {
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
      "\u672c\u671f\u6709 1 \u9879\u91cd\u70b9\u8fdb\u5c55\u5f85\u4f60\u6838\u9a8c";
    const zhHighlight =
      "\u91cd\u70b9\uff1a\u5b8c\u6210\u4e2d\u6587\u63a8\u8350\u5f15\u64ce\u9a8c\u6536";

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
          synthesis_mode: "deterministic",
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
    expect(calls[0]?.refresh).toBeNull();

    // Clicking Refresh sends refresh=true with locale=zh-CN.
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.personalPulse.refresh }),
    );
    await waitFor(() =>
      expect(calls.some((c) => c.refresh === "true")).toBe(true),
    );
    const refreshCall = calls.find((c) => c.refresh === "true");
    expect(refreshCall?.locale).toBe("zh-CN");
  });

  it("sends locale and force_refresh on Ideas distill, announces created/updated counts, and links conversation evidence", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let capturedBody: Record<string, unknown> | undefined;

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
          created_count: 1,
          items: [],
          locale: "zh-CN",
          scanned_sources: ["conversations", "wiki_proposals", "automations"],
          synthesis_mode: "deterministic" as const,
          updated_count: 1,
        };
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/ideas`);

    expect(await screen.findByText(zhIdeaTitle)).toBeVisible();

    // Expanding evidence shows clickable conversation room link.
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

    // Clicking Distill sends locale=zh-CN and force_refresh=true.
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.personalPulse.distillButton }),
    );
    await waitFor(() => expect(capturedBody).toBeDefined());
    expect(capturedBody?.locale).toBe("zh-CN");
    expect(capturedBody?.force_refresh).toBe(true);

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      zhCN.personalPulse.sourceNameConversations,
    );
    expect(status).toHaveTextContent(
      zhCN.personalPulse.sourceNameWikiProposals,
    );
    expect(status).toHaveTextContent(zhCN.personalPulse.sourceNameAutomations);
  });

  it("renders workspace Goal recommendations, promotes Idea-backed recommendation with locale, shows next step, and announces auto-achieved", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let capturedGoalsLocale: string | null = null;
    let promoteBody: Record<string, unknown> | undefined;

    const zhRecTitle = "\u5b8c\u6210\u53d1\u5e03\u524d\u4e2d\u6587\u9a8c\u6536";
    const zhRecRationale =
      "\u6765\u81ea\u8fd1\u671f\u70b9\u5b50\u4e0e\u5f85\u529e\u4efb\u52a1\u4ea4\u53c9\u5370\u8bc1";
    const zhNextStep =
      "\u4efb\u52a1 #42 \u5df2\u5b8c\u6210\uff0c\u5efa\u8bae\u7acb\u5373\u6838\u9a8c\u68c0\u67e5\u70b9\u3002";

    let goalStatus: PersonalGoal["status"] = "active";
    let promotedGoal: PersonalGoal | null = null;
    const activeGoal = () =>
      makeGoal(tenantId, {
        checkpoints: [
          {
            id: "cp_ready",
            kind: "work_item",
            ready_to_verify: true,
            title: "\u6838\u9a8c\u4e2d\u6587\u63a8\u8350\u5361\u7247",
            verified: goalStatus === "achieved",
          },
        ],
        id: "goal_cn_1",
        recommended_next_action: "verify_checkpoint",
        recommended_next_step: zhNextStep,
        status: goalStatus,
        title: "\u63d0\u5347 Personal Pulse \u4f53\u9a8c",
      });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (request): PersonalGoalListResponse => {
        capturedGoalsLocale = request.query.get("locale");
        const statusParam = request.query.get("status");
        const allGoals = promotedGoal
          ? [activeGoal(), promotedGoal]
          : [activeGoal()];
        const visible = allGoals.filter(
          (g) =>
            !statusParam || statusParam === "all" || g.status === statusParam,
        );
        return {
          items: visible,
          locale: "zh-CN",
          recommendations: [
            {
              cadence: "weekly",
              checkpoints: [
                "\u5b8c\u6210\u9996\u8f6e\u9a8c\u6536",
                "\u5c01\u5b58\u672c\u5730\u8bc1\u636e",
              ],
              confidence: 88,
              evidence: [
                {
                  kind: "idea",
                  label: "\u70b9\u5b50 \u00b7 \u4e2d\u6587\u63a8\u8350",
                },
              ],
              outcome:
                "\u786e\u4fdd\u4e09\u5927\u6a21\u5757\u4e2d\u6587\u63a8\u8350\u7a33\u5b9a\u53ef\u7528",
              rationale: zhRecRationale,
              source_idea_id: "idea_rec_1",
              source_key: "rec:idea:idea_rec_1",
              title: zhRecTitle,
            },
          ],
          summary: {
            achieved: goalStatus === "achieved" ? 1 : 0,
            active: (goalStatus === "active" ? 1 : 0) + (promotedGoal ? 1 : 0),
            locked_contracts: 1,
            total_checkpoints: 1,
            verified_checkpoints: goalStatus === "achieved" ? 1 : 0,
          },
          synthesis_mode: "deterministic",
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
      (request): PromotePersonalIdeaResponse => {
        promoteBody = request.body as Record<string, unknown> | undefined;
        promotedGoal = makeGoal(tenantId, {
          id: "goal_promoted_1",
          source_idea_id: "idea_rec_1",
          title: zhRecTitle,
        });
        return {
          goal: promotedGoal,
          idea: makeIdea(tenantId, {
            id: "idea_rec_1",
            promoted_goal_id: "goal_promoted_1",
            status: "promoted",
          }),
        };
      },
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      (): PersonalGoal => {
        goalStatus = "achieved";
        return activeGoal();
      },
    );

    renderPulseRoute(runtime, `/t/${tenantId}/goals`);

    expect(await screen.findByText(zhNextStep)).toBeVisible();
    expect(capturedGoalsLocale).toBe("zh-CN");
    expect(screen.getByText(zhRecTitle)).toBeVisible();
    expect(screen.getByText(zhRecRationale)).toBeVisible();

    // Clicking next-step verify action opens verification input; confirming announces auto-achieved.
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.personalPulse.goalNextStepActionVerify,
      }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.personalPulse.checkpointVerifyConfirm,
      }),
    );
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(zhCN.personalPulse.goalViewAchievedTab);

    // Adopting an Idea-backed recommendation opens modal pre-filled and calls promote with locale.
    fireEvent.click(
      screen.getByRole("button", {
        name: uxA11yW2Zh.uxA11yW2.adoptGoalRecommendationTarget.replace(
          "{title}",
          zhRecTitle,
        ),
      }),
    );
    expect(await screen.findByDisplayValue(zhRecTitle)).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.personalPulse.createGoalSubmit }),
    );
    await waitFor(() => expect(promoteBody).toBeDefined());
    expect(promoteBody?.locale).toBe("zh-CN");
    expect(promoteBody?.title).toBe(zhRecTitle);
  });

  it("hides EditionAudioStrip and zero KPI ledger when Moments is empty and localizes raw waiting status", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let emptyMode = true;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition =>
        emptyMode
          ? makeMomentsEdition(tenantId, {
              focus_priorities: [],
              metrics: {
                active_goals: 0,
                active_proactive_rules: 0,
                completed_work_items: 0,
                fresh_ideas: 0,
                locked_contracts: 0,
                verified_checkpoints: 0,
              },
              moments: [],
              summary_narration: "",
            })
          : makeMomentsEdition(tenantId, {
              focus_priorities: [
                {
                  kind: "work_item",
                  rank: 1,
                  route_path: `/t/${tenantId}/dashboard`,
                  status_label: "waiting",
                  subtitle: "Waiting for approval",
                  title: "Release cut signoff",
                },
              ],
            }),
    );

    const view = renderPulseRoute(runtime, `/t/${tenantId}/moments`);
    expect(await screen.findByText("Quiet local edition")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Listen to edition" }),
    ).toBeNull();
    expect(screen.queryByText("Active goals")).toBeNull();
    expect(screen.queryByText("Clear runway today")).toBeNull();
    view.unmount();

    emptyMode = false;
    renderPulseRoute(runtime, `/t/${tenantId}/moments`);
    expect(await screen.findByText("Release cut signoff")).toBeVisible();
    expect(screen.getByText("Waiting on you")).toBeVisible();
    expect(screen.queryByText("waiting")).toBeNull();
  });

  it("falls back to loaded items when server counts/summary are omitted or zero on Ideas and Goals", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 0, incubating: 0, promoted: 0 },
        items: [
          makeIdea(tenantId, { id: "idea_a", status: "fresh" }),
          makeIdea(tenantId, { id: "idea_b", status: "fresh" }),
        ],
      }),
    );

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [
          makeGoal(tenantId, {
            checkpoints: [
              {
                id: "cp_1",
                kind: "manual",
                title: "Done check",
                verified: true,
              },
              {
                id: "cp_2",
                kind: "manual",
                title: "Pending check",
                verified: false,
              },
            ],
            contract_locked: true,
            id: "goal_fallback",
            status: "active",
          }),
        ],
        summary: {
          achieved: 0,
          active: 0,
          locked_contracts: 0,
          total_checkpoints: 0,
          verified_checkpoints: 0,
        },
      }),
    );

    const ideasView = renderPulseRoute(runtime, `/t/${tenantId}/ideas`);
    expect(await screen.findByRole("tab", { name: "Fresh (2)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "All (2)" })).toBeVisible();
    ideasView.unmount();

    renderPulseRoute(runtime, `/t/${tenantId}/goals`);
    expect(
      await screen.findByRole("tab", { name: "Active (1)" }),
    ).toBeVisible();
    expect(screen.getByText("1 / 2")).toBeVisible();
  });

  it("keeps non-zero KPI ledger and EditionAudioStrip visible under StrictMode when moments/focus are empty but metrics or narration exist", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let mode: "quiet-empty" | "nonzero-metrics" | "narration-only" =
      "quiet-empty";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition => {
        if (mode === "quiet-empty") {
          return makeMomentsEdition(tenantId, {
            focus_priorities: [],
            metrics: {
              active_goals: 0,
              active_proactive_rules: 0,
              completed_work_items: 0,
              fresh_ideas: 0,
              locked_contracts: 0,
              verified_checkpoints: 0,
            },
            moments: [],
            summary_narration: "",
          });
        }
        if (mode === "nonzero-metrics") {
          return makeMomentsEdition(tenantId, {
            focus_priorities: [],
            metrics: {
              active_goals: 2,
              active_proactive_rules: 0,
              completed_work_items: 0,
              fresh_ideas: 0,
              locked_contracts: 1,
              verified_checkpoints: 0,
            },
            moments: [],
            summary_narration: "",
          });
        }
        return makeMomentsEdition(tenantId, {
          focus_priorities: [],
          locale: "en",
          metrics: {
            active_goals: 0,
            active_proactive_rules: 0,
            completed_work_items: 0,
            fresh_ideas: 0,
            locked_contracts: 0,
            verified_checkpoints: 0,
          },
          moments: [],
          summary_narration: "Good morning. Deep focus runway is clear today.",
        });
      },
    );

    const renderStrictMoments = () => {
      const queryClient = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      return render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter initialEntries={[`/t/${tenantId}/moments`]}>
                <Routes>
                  <Route
                    element={<MomentsPage />}
                    path="/t/:tenantId/moments"
                  />
                </Routes>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
    };

    // 1. All-zero metrics + no summary_narration -> quiet empty edition hides zero ledger & audio strip.
    const quietView = renderStrictMoments();
    expect(await screen.findByText("Quiet local edition")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Listen to edition" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Active goals")).not.toBeInTheDocument();
    quietView.unmount();

    // 2. Non-zero KPI metrics without moments/focus -> keeps ledger & audio strip visible.
    mode = "nonzero-metrics";
    const metricsView = renderStrictMoments();
    expect(await screen.findByText("Active goals")).toBeVisible();
    expect(screen.getByText("Locked criteria")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Listen to edition" }),
    ).toBeVisible();
    metricsView.unmount();

    // 3. All-zero metrics with explicit summary_narration -> keeps EditionAudioStrip visible.
    mode = "narration-only";
    const narrationView = renderStrictMoments();
    expect(
      await screen.findByText(
        "Good morning. Deep focus runway is clear today.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Listen to edition" }),
    ).toBeVisible();
    expect(screen.getByText("Active goals")).toBeVisible();
    narrationView.unmount();
  });

  it("preserves Ideas tab counts across filtered tab switches, mutations, and tenant switches under StrictMode when server omits counts", async () => {
    const runtime = createTestTeamHubRuntime();
    const storeByTenant: Record<string, PersonalIdea[]> = {
      "tenant-a": [
        makeIdea("tenant-a", {
          id: "idea_a1",
          status: "fresh",
          title: "Fresh Alpha 1",
        }),
        makeIdea("tenant-a", {
          id: "idea_a2",
          status: "fresh",
          title: "Fresh Alpha 2",
        }),
        makeIdea("tenant-a", {
          id: "idea_a3",
          status: "incubating",
          title: "Incubating Alpha",
        }),
        makeIdea("tenant-a", {
          id: "idea_a4",
          status: "promoted",
          title: "Promoted Alpha",
        }),
      ],
      "tenant-b": [
        makeIdea("tenant-b", {
          id: "idea_b1",
          status: "fresh",
          title: "Fresh Beta 1",
        }),
      ],
    };

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (request): PersonalIdeaListResponse => {
        const currentTenant = request.params.tenantId!;
        const statusParam = request.query.get("status") ?? "all";
        const allItems = storeByTenant[currentTenant] ?? [];
        const items =
          statusParam === "all"
            ? allItems
            : allItems.filter((item) => item.status === statusParam);
        return {
          counts: { dismissed: 0, fresh: 0, incubating: 0, promoted: 0 },
          items,
        };
      },
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      (request): PersonalIdea => {
        const currentTenant = request.params.tenantId!;
        const body = request.body as { status?: PersonalIdea["status"] };
        const list = storeByTenant[currentTenant] ?? [];
        const idx = list.findIndex((item) => item.id === request.params.ideaId);
        const existing = list[idx]!;
        const updated: PersonalIdea = {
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
    const router = createMemoryRouter(
      [{ element: <IdeasPage />, path: "/t/:tenantId/ideas" }],
      { initialEntries: ["/t/tenant-a/ideas"] },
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

    // Switch to All and verify full unfiltered baseline.
    fireEvent.click(await screen.findByRole("tab", { name: /^All / }));
    expect(await screen.findByRole("tab", { name: "Fresh (2)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Incubating (1)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Promoted (1)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Dismissed (0)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "All (4)" })).toBeVisible();

    // Switch to Incubating (server returns only 1 incubating item with all-zero counts).
    fireEvent.click(screen.getByRole("tab", { name: "Incubating (1)" }));
    expect(await screen.findByText("Incubating Alpha")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Fresh (2)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Incubating (1)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Promoted (1)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "All (4)" })).toBeVisible();

    // Switch to empty Dismissed tab (server returns [] with all-zero counts) — no collapse.
    fireEvent.click(screen.getByRole("tab", { name: "Dismissed (0)" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Fresh (2)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Incubating (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Promoted (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "All (4)" })).toBeVisible();
    });

    // Mutate from Incubating -> Dismissed while on a filtered tab and verify refreshed counts.
    fireEvent.click(screen.getByRole("tab", { name: "Incubating (1)" }));
    expect(await screen.findByText("Incubating Alpha")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: /^Dismiss idea: Incubating Alpha/ }),
    );
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Incubating (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Dismissed (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Fresh (2)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Promoted (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "All (4)" })).toBeVisible();
    });

    // Switch tenant and verify tenant-a counts do not leak into tenant-b.
    await act(async () => {
      await router.navigate("/t/tenant-b/ideas");
    });
    expect(await screen.findByText("Fresh Beta 1")).toBeVisible();
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Fresh (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Incubating (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Promoted (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Dismissed (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "All (1)" })).toBeVisible();
    });
  });

  it("preserves Goals summary and tab counts across filtered tab switches, mutations, and tenant switches under StrictMode when server omits summary", async () => {
    const runtime = createTestTeamHubRuntime();
    const storeByTenant: Record<string, PersonalGoal[]> = {
      "tenant-a": [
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
      "tenant-b": [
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
    };

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (request): PersonalGoalListResponse => {
        const currentTenant = request.params.tenantId!;
        const statusParam = request.query.get("status") ?? "all";
        const allGoals = storeByTenant[currentTenant] ?? [];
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
        const list = storeByTenant[currentTenant] ?? [];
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
      await screen.findByRole("tab", { name: "Active (2)" }),
    ).toBeVisible();
    expect(screen.getByRole("tab", { name: "Achieved (1)" })).toBeVisible();
    expect(screen.getByText("3 / 5")).toBeVisible();

    // Switch to Achieved (API returns only 1 achieved goal with all-zero summary).
    fireEvent.click(screen.getByRole("tab", { name: "Achieved (1)" }));
    expect(
      (await screen.findAllByRole("heading", { name: "Achieved Goal A3" }))
        .length,
    ).toBeGreaterThan(0);
    expect(screen.getByRole("tab", { name: "Active (2)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Achieved (1)" })).toBeVisible();
    expect(screen.getByText("3 / 5")).toBeVisible();

    // Switch to empty Paused tab — Active (2), Achieved (1), and 3 / 5 must stay intact.
    fireEvent.click(screen.getByRole("tab", { name: "Paused" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Active (2)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Achieved (1)" })).toBeVisible();
      expect(screen.getByText("3 / 5")).toBeVisible();
    });

    // Switch to Active and pause one active goal — baseline updates cleanly.
    fireEvent.click(screen.getByRole("tab", { name: "Active (2)" }));
    expect(
      (await screen.findAllByRole("heading", { name: "Active Goal A1" }))
        .length,
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Active (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Achieved (1)" })).toBeVisible();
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
      expect(screen.getByRole("tab", { name: "Active (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Achieved" })).toBeVisible();
      expect(screen.getByText("0 / 1")).toBeVisible();
    });
  });

  it("clears Ideas counts to zero on empty filtered tab after external deletion and populates other buckets on cold start under StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let items: PersonalIdea[] = [
      makeIdea(tenantId, {
        id: "idea_inc_cold",
        status: "incubating",
        title: "Cold Incubating Idea",
      }),
      makeIdea(tenantId, {
        id: "idea_prom_cold",
        status: "promoted",
        title: "Cold Promoted Idea",
      }),
    ];
    let returnPositiveServerCounts = false;
    let allFetchCount = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (request): PersonalIdeaListResponse => {
        const statusParam = request.query.get("status") ?? "all";
        if (statusParam === "all") allFetchCount += 1;
        const filtered =
          statusParam === "all"
            ? items
            : items.filter((item) => item.status === statusParam);
        const counts = returnPositiveServerCounts
          ? {
              dismissed: items.filter((i) => i.status === "dismissed").length,
              fresh: items.filter((i) => i.status === "fresh").length,
              incubating: items.filter((i) => i.status === "incubating").length,
              promoted: items.filter((i) => i.status === "promoted").length,
            }
          : { dismissed: 0, fresh: 0, incubating: 0, promoted: 0 };
        return { counts, items: filtered };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const router = createMemoryRouter(
      [{ element: <IdeasPage />, path: "/t/:tenantId/ideas" }],
      { initialEntries: [`/t/${tenantId}/ideas`] },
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

    // 1. Cold start lands on empty default "fresh" tab with explicit all-zero counts;
    // must automatically query "all" and reflect incubating/promoted items without clicking All.
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Fresh (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Incubating (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Promoted (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "All (2)" })).toBeVisible();
    });

    // 2. External deletion removes all items while staying on empty "fresh" tab -> refresh resets to 0.
    items = [];
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "ideas", tenantId, { status: "fresh" }],
      });
    });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Fresh (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Incubating (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Promoted (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "All (0)" })).toBeVisible();
    });

    // 3. Server starts returning positive counts (non-fallback), then externally deletes last item -> must reset to 0.
    items = [
      makeIdea(tenantId, {
        id: "idea_inc_2",
        status: "incubating",
        title: "Temporary Incubating Idea",
      }),
    ];
    returnPositiveServerCounts = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "ideas", tenantId],
      });
    });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Incubating (1)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "All (1)" })).toBeVisible();
    });

    items = [];
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "ideas", tenantId, { status: "fresh" }],
      });
    });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Fresh (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Incubating (0)" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "All (0)" })).toBeVisible();
    });
    expect(allFetchCount).toBeGreaterThanOrEqual(2);
    expect(allFetchCount).toBeLessThanOrEqual(6);
  });

  it("clears Goals summary to zero on empty filtered tab after external deletion and populates other buckets on cold start under StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let goalsStore: PersonalGoal[] = [
      makeGoal(tenantId, {
        checkpoints: [
          { id: "cp_done_1", kind: "manual", title: "Done 1", verified: true },
          { id: "cp_done_2", kind: "manual", title: "Done 2", verified: true },
        ],
        contract_locked: true,
        id: "goal_cold_achieved",
        status: "achieved",
        title: "Cold Achieved Goal",
      }),
    ];
    let returnPositiveServerSummary = false;
    let allFetchCount = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (request): PersonalGoalListResponse => {
        const statusParam = request.query.get("status") ?? "all";
        if (statusParam === "all") allFetchCount += 1;
        const filtered =
          statusParam === "all"
            ? goalsStore
            : goalsStore.filter((goal) => goal.status === statusParam);
        const summary = returnPositiveServerSummary
          ? {
              achieved: goalsStore.filter((g) => g.status === "achieved")
                .length,
              active: goalsStore.filter((g) => g.status === "active").length,
              locked_contracts: goalsStore.filter((g) => g.contract_locked)
                .length,
              total_checkpoints: goalsStore.reduce(
                (sum, g) => sum + (g.checkpoints?.length ?? 0),
                0,
              ),
              verified_checkpoints: goalsStore.reduce(
                (sum, g) =>
                  sum +
                  (g.checkpoints?.filter((cp) => cp.verified).length ?? 0),
                0,
              ),
            }
          : {
              achieved: 0,
              active: 0,
              locked_contracts: 0,
              total_checkpoints: 0,
              verified_checkpoints: 0,
            };
        return { items: filtered, summary };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const router = createMemoryRouter(
      [{ element: <GoalsPage />, path: "/t/:tenantId/goals" }],
      { initialEntries: [`/t/${tenantId}/goals`] },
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

    // 1. Cold start lands on empty default "active" tab with explicit all-zero summary;
    // must automatically query "all" and display Achieved (1) and 2 / 2 proofs.
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Active" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Achieved (1)" })).toBeVisible();
      expect(screen.getByText("2 / 2")).toBeVisible();
    });

    // 2. External deletion removes the last goal while staying on empty "active" tab -> Refresh resets to 0.
    goalsStore = [];
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Active" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Achieved" })).toBeVisible();
      expect(screen.getByText("0 / 0")).toBeVisible();
    });

    // 3. Server returns positive summary (non-fallback), then externally deletes last goal -> Refresh resets to 0.
    goalsStore = [
      makeGoal(tenantId, {
        checkpoints: [
          { id: "cp_done_3", kind: "manual", title: "Done 3", verified: true },
        ],
        contract_locked: true,
        id: "goal_ach_2",
        status: "achieved",
        title: "Temporary Achieved Goal",
      }),
    ];
    returnPositiveServerSummary = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Achieved (1)" })).toBeVisible();
      expect(screen.getByText("1 / 1")).toBeVisible();
    });

    goalsStore = [];
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Active" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Achieved" })).toBeVisible();
      expect(screen.getByText("0 / 0")).toBeVisible();
    });
    expect(allFetchCount).toBeGreaterThanOrEqual(2);
    expect(allFetchCount).toBeLessThanOrEqual(6);
  });
});
