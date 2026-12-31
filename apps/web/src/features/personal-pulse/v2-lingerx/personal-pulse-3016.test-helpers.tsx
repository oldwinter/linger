import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";

import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { GoalsPage } from "../goals-page";
import { IdeasPage } from "../ideas-page";
import { MomentsPage } from "../moments-page";
import type {
  PersonalGoal,
  PersonalIdea,
  PersonalMomentsEdition,
  PersonalPulseCuration,
} from "../queries";

export function seedTestAuth(
  queryClient: QueryClient,
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  accountId = runtime.seed.identity.account.id,
  sessionId = `sess_${accountId}`,
) {
  const identity = {
    ...runtime.seed.identity,
    account: {
      ...runtime.seed.identity.account,
      id: accountId,
    },
  };
  queryClient.setQueryData(teamHubSessionQueryKey, {
    account_id: accountId,
    created_at: "2026-12-27T00:00:00Z",
    expires_at: "2027-01-27T00:00:00Z",
    id: sessionId,
    identity,
  });
  queryClient.setQueryData(teamHubIdentityQueryKey, identity);
}

export function renderStrictRoute(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialPath: string,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  seedTestAuth(queryClient, runtime);
  return render(
    <StrictMode>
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
      </QueryClientProvider>
    </StrictMode>,
  );
}

export function makeEdition(
  tenantId: string,
  overrides: Partial<PersonalMomentsEdition> = {},
): PersonalMomentsEdition {
  return {
    clues_count: 1,
    curated_count: 1,
    dreaming_rules: [],
    edition_slot: "morning",
    focus_priorities: [],
    generated_at: "2026-12-27T01:00:00Z",
    generating: false,
    generation_source: "llm",
    headline: "Two things stand out first today.",
    highlights: ["Confirm the Q1 migration window with Alex."],
    locale: "en",
    metrics: {
      active_goals: 1,
      active_proactive_rules: 1,
      completed_work_items: 2,
      fresh_ideas: 2,
      locked_contracts: 0,
      verified_checkpoints: 1,
    },
    model_name: "local/qwen3-8b",
    moments: [
      {
        category: "needs_you",
        evidence_refs: [
          {
            date: "2026-12-26",
            kind: "meeting_memo",
            label: "Design Sync",
            ref: "cap_01",
          },
        ],
        is_new: true,
        key: "moment:alex_reply",
        kind: "work_running",
        recommended_action: {
          action_kind: "delegate",
          label: "Have assistant draft reply",
          route_path: `/t/${tenantId}/library/meetings?entry=cap_01`,
          run_prompt: "Draft a concise timeline reply to Alex.",
        },
        route_path: `/t/${tenantId}/library/meetings?entry=cap_01`,
        source_label: "Meetings",
        summary: "You offered to confirm the migration window today.",
        timestamp: "2026-12-26T16:20:00Z",
        title: "Reply to Alex on migration window",
        topic_signature: "topic:9f3a2b1c4d5e",
      },
    ],
    overflow_moments: [
      {
        category: "reflections",
        key: "moment:overflow_1",
        kind: "pocket_reflection",
        route_path: `/t/${tenantId}/library/day`,
        source_label: "Pocket Notes",
        summary: "Minor recap note from earlier in the week.",
        timestamp: "2026-12-25T10:00:00Z",
        title: "Minor weekly recap",
      },
    ],
    reference_day: "2026-12-27",
    summary_narration: "Good morning. Two things stand out today.",
    ...overrides,
  };
}

export function makeCuration(
  overrides: Partial<PersonalPulseCuration> = {},
): PersonalPulseCuration {
  return {
    auto_nightly_enabled: true,
    focus_prompt: "",
    local_morning_hour: 7,
    muted_topics: [],
    timezone: "UTC",
    updated_at: "2026-12-27T01:00:00Z",
    ...overrides,
  };
}

export function makeIdea(
  tenantId: string,
  overrides: Partial<PersonalIdea> = {},
): PersonalIdea {
  return {
    confidence: 90,
    created_at: "2026-12-27T01:00:00Z",
    evidence: [
      {
        date: "2026-12-26",
        kind: "meeting_memo",
        label: "Design Sync",
        ref: "cap_01",
      },
    ],
    id: "idea_v2_1",
    locale: "en",
    origin_kind: "meeting",
    owner_actor_id: "act_human",
    run_prompt: "Draft the 3-bullet API migration timeline for Alex.",
    status: "fresh",
    suggested_first_step: "Draft a 3-bullet timeline update.",
    suggestion_category: "errand",
    summary: "Send the migration timeline update promised in Design Sync.",
    tags: ["follow-up"],
    tenant_id: tenantId,
    title: "Send API migration summary to Alex",
    topic_signature: "topic:9f3a2b1c4d5e",
    updated_at: "2026-12-27T01:00:00Z",
    why_now: "You promised to follow up before Friday.",
    ...overrides,
  };
}

export function makeGoal(
  tenantId: string,
  overrides: Partial<PersonalGoal> = {},
): PersonalGoal {
  return {
    boundaries: {
      quiet_hours: "22:00 – 08:00",
      write_policy: "Draft locally; ask before sending externally",
    },
    cadence: "weekly",
    checkpoints: [
      {
        evidence_digest: "sha256:abc123456789",
        evidence_note: "Verified locally",
        id: "cp_1",
        kind: "local_evidence",
        title: "Verify staging migration",
        verified: true,
      },
      {
        id: "cp_2",
        kind: "manual",
        title: "Notify pilot users",
        verified: false,
      },
    ],
    contract_locked: true,
    contract_revision: 2,
    created_at: "2026-12-20T09:00:00Z",
    health: "on_track",
    id: "goal_v2_1",
    linked_work_item_ids: [],
    linked_work_items: [],
    next_step_nudge:
      "Staging is verified — ask your assistant to draft the pilot notice.",
    outcome: "Ship the Q1 migration smoothly with zero dropped users.",
    owner_actor_id: "act_human",
    progress_percent: 50,
    recommended_next_step: "Fallback deterministic step",
    status: "active",
    target_date: "2026-12-31",
    tenant_id: tenantId,
    title: "Ship Q1 migration",
    updated_at: "2026-12-27T09:00:00Z",
    ...overrides,
  };
}
