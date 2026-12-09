import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { GoalsPage } from "./goals-page";
import { IdeasPage } from "./ideas-page";
import { MomentsPage } from "./moments-page";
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

describe("Personal Pulse (Moments, Ideas, Goals)", () => {
  it("renders Moments edition, expands proof digest, and records Dreaming rule feedback", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const feedbackSpy = vi.fn();

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition => ({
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
        generated_at: "2026-12-09T08:00:00Z",
        headline:
          "1 active goal moving forward with 1 host-verified checkpoint.",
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
      }),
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
    expect(screen.getByText("Morning Edition")).toBeVisible();
    expect(screen.getByText("Vendor invoices -> Tell now")).toBeVisible();
    expect(screen.getByText("sha256:9f3c21ab45de")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Inspect proof" }));
    expect(
      screen.getByText("Verified local digest saved in Library."),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Tell sooner" }));
    await waitFor(() => expect(feedbackSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Tuned Dreaming rule:/i)).toBeVisible();
  });

  it("captures a manual spark, expands evidence, and promotes an Idea to a Goal", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const promoteSpy = vi.fn();

    let ideas: PersonalIdea[] = [
      {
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
      },
    ];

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
          goal: {
            boundaries: { write_policy: "Draft locally" },
            cadence: "weekly",
            checkpoints: [],
            contract_locked: true,
            contract_revision: 1,
            created_at: "2026-12-09T08:00:00Z",
            health: "on_track",
            id: "goal_promoted_1",
            linked_work_item_ids: [],
            outcome: "Synthesize local Wiki notes every Sunday night.",
            owner_actor_id: "act_human",
            progress_percent: 0,
            source_idea_id: "idea_1",
            status: "active",
            tenant_id: tenantId,
            title: "Weekly Local Wiki Digest",
            updated_at: "2026-12-09T08:00:00Z",
          },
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
    expect(
      await screen.findByText("Promote spark into a Host-Verified Goal"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Create Goal & link spark" }),
    );
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledTimes(1));
  });

  it("verifies a checkpoint with local evidence and unlocks a Host-Owned Goal Contract", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const patchBodies: unknown[] = [];

    let goal: PersonalGoal = {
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
    };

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

    expect(await screen.findByText("Host-locked · rev #2")).toBeVisible();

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
});
