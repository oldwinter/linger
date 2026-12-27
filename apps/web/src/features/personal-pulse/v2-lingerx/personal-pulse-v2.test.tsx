import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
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
import pulseV2Zh from "@/i18n/locales/lingerx/personal-pulse-v2.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { GoalsPage } from "../goals-page";
import { IdeasPage } from "../ideas-page";
import { MomentsPage } from "../moments-page";
import {
  MOMENTS_GENERATING_POLL_INTERVAL_MS,
  MOMENTS_GENERATING_POLL_MAX_MS,
  type PersonalGoal,
  type PersonalGoalListResponse,
  type PersonalIdea,
  type PersonalIdeaListResponse,
  type PersonalMomentFeedbackResponse,
  type PersonalMomentsEdition,
  type PersonalPulseCuration,
} from "../queries";
import {
  CURATION_FOCUS_PROMPT_MAX_CODE_POINTS,
  countCodePoints,
  extractMomentFeedbackScope,
  normalizeCurationState,
  normalizeSuggestionCategory,
  resolveGoalCoachNudge,
  resolveMomentPrimaryAction,
  resolveSafePulseRoutePath,
  safeGoals,
  safeIdeas,
  safeMoments,
  safeMutedTopics,
  validateAndNormalizeCurationDraft,
} from "./personal-pulse-v2-model";

function renderStrictRoute(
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

function makeEdition(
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

function makeIdea(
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

function makeGoal(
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
    title: "Ship Q1 API migration",
    updated_at: "2026-12-27T01:00:00Z",
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  clearToasts();
  resetLanguageForTest();
});

describe("Personal Pulse v2 pure model guards & zh-CN copy hygiene", () => {
  it("handles Go null slices, surrogate-pair codepoints, route open-redirects, and curation bounds safely", () => {
    expect(safeMoments(null)).toEqual([]);
    expect(safeIdeas([null, { id: "" }])).toEqual([]);
    expect(safeGoals([undefined, { id: "g1" }])).toHaveLength(1);
    expect(safeMutedTopics(["  Alpha ", "alpha", "", null, "Beta"])).toEqual([
      "Alpha",
      "Beta",
    ]);

    // Open-redirect and Lab gate protection
    expect(resolveSafePulseRoutePath("javascript:alert(1)")).toBeNull();
    expect(resolveSafePulseRoutePath("//evil.example/t/1/goals")).toBeNull();
    expect(resolveSafePulseRoutePath("/t/1/goals\\evil")).toBeNull();
    expect(resolveSafePulseRoutePath("https://evil.example/t/1")).toBeNull();
    expect(
      resolveSafePulseRoutePath("/t/ten_1/library/life-alchemy", {
        lifeAlchemyEnabled: false,
      }),
    ).toBeNull();
    expect(
      resolveSafePulseRoutePath("/t/ten_1/library/life-alchemy", {
        lifeAlchemyEnabled: true,
      }),
    ).toBe("/t/ten_1/library/life-alchemy");
    expect(resolveSafePulseRoutePath("/t/ten_1/goals?goal=g1")).toBe(
      "/t/ten_1/goals?goal=g1",
    );

    // Surrogate-pair emoji codepoint counting (400 emojis === 400 codepoints)
    const maxEmojis = "\u{1F680}".repeat(CURATION_FOCUS_PROMPT_MAX_CODE_POINTS);
    expect(countCodePoints(maxEmojis)).toBe(400);
    expect(
      validateAndNormalizeCurationDraft({
        autoNightlyEnabled: true,
        focusPrompt: maxEmojis,
        localMorningHour: 99,
        mutedTopics: ["billing", "BILLING"],
        timezone: "Asia/Shanghai",
      }),
    ).toEqual({
      focusCodePoints: 400,
      ok: true,
      payload: {
        auto_nightly_enabled: true,
        focus_prompt: maxEmojis,
        local_morning_hour: 23,
        muted_topics: ["billing"],
        timezone: "Asia/Shanghai",
      },
    });
    expect(
      validateAndNormalizeCurationDraft({
        autoNightlyEnabled: false,
        focusPrompt: `${maxEmojis}x`,
        localMorningHour: -5,
        mutedTopics: [],
      }).ok,
    ).toBe(false);

    expect(normalizeCurationState(null).local_morning_hour).toBe(7);
    expect(
      normalizeSuggestionCategory({
        origin_kind: "wiki_collision",
        suggestion_category: undefined,
      }),
    ).toBe("wiki_gap");
    expect(resolveGoalCoachNudge(makeGoal("t1"))).toBe(
      "Staging is verified — ask your assistant to draft the pilot notice.",
    );
    expect(resolveGoalCoachNudge(makeGoal("t1", { next_step_nudge: "" }))).toBe(
      "Fallback deterministic step",
    );

    const action = resolveMomentPrimaryAction(makeEdition("t1").moments[0]!, {
      fallbackOpenLabel: "Open",
    });
    expect(action).toEqual({
      actionKind: "delegate",
      kind: "delegate",
      label: "Have assistant draft reply",
      prompt: "Draft a concise timeline reply to Alex.",
    });

    const scope = extractMomentFeedbackScope(makeEdition("t1").moments[0]!);
    expect(scope).toEqual({
      entityAnchors: ["Design Sync"],
      topicSignature: "topic:9f3a2b1c4d5e",
    });
  });

  it("contains zero banned jargon or glossary violations in personal-pulse-v2.zh-CN.json", () => {
    const forbiddenTerms = [
      "\u79c1\u4eba\u6848\u5934",
      "\u63d0\u70bc\u672c\u5730\u4fe1\u53f7",
      "\u5951\u5408\u5ea6",
      "SPK-",
      "\u9a8c\u6536\u6807\u51c6",
      "\u5c01\u5b58\u8bc1\u636e",
      "sha256:",
      "\u7ec8\u5c40\u7ed3\u679c\u4e0e\u5b8c\u6210\u5b9a\u4e49",
      "\u4e0b\u8fbe\u8f6c\u5411",
      "\u591c\u95f4\u53cd\u520d",
      "\u5f71\u5b50\u89c2\u5bdf",
      "\u751f\u6d3b\u70bc\u91d1",
      "\u672c\u5730\u98de\u8f6e",
      "\u76ee\u6807\u9a7e\u9a76\u8231",
      "\u70b9\u5b50\u7d22\u5f15\u684c",
      "\u672c\u673a\u4f18\u5148",
      "\u667a\u80fd\u4f53",
      "\u623f\u95f4",
      "\u4f8b\u7a0b",
      "\u4f8b\u884c",
      "\u5b9a\u65f6\u4efb\u52a1",
      "\u60a8",
      "...",
    ];
    const allStrings = Object.values(pulseV2Zh.personalPulseV2Lingerx).flatMap(
      (entry) => (typeof entry === "string" ? [entry] : Object.values(entry)),
    );
    for (const value of allStrings) {
      for (const term of forbiddenTerms) {
        expect(value, `Unexpected term "${term}" in "${value}"`).not.toContain(
          term,
        );
      }
    }
  });
});

describe("Personal Pulse v2 Moments async polling, CurationBar, and topic_signature cooldown", () => {
  it("polls generating=true with refresh=false every 3000ms under StrictMode and stops when generating clears or hits 90s cap", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const requests: Array<{ refresh: string | null }> = [];
    let mode: "initial" | "generating" | "done" = "initial";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (req): PersonalMomentsEdition => {
        const refresh = req.query.get("refresh");
        requests.push({ refresh });
        if (refresh === "true") {
          mode = "generating";
          return makeEdition(tenantId, {
            generating: true,
            generation_source: "fallback",
            headline: "Refreshing your brief...",
          });
        }
        if (mode === "generating") {
          const pollReads = requests.filter(
            (r) => r.refresh === "false",
          ).length;
          if (pollReads >= 3) {
            mode = "done";
            return makeEdition(tenantId, {
              generating: false,
              generation_source: "llm",
              headline: "Freshly synthesized brief ready.",
            });
          }
          return makeEdition(tenantId, {
            generating: true,
            generation_source: "fallback",
            headline: "Refreshing your brief...",
          });
        }
        return makeEdition(tenantId, {
          generating: false,
          generation_source: "fallback",
          headline: "Initial cached brief.",
        });
      },
    );

    const { container } = renderStrictRoute(runtime, `/t/${tenantId}/moments`);

    expect(
      await screen.findByRole("heading", { name: "Initial cached brief." }),
    ).toBeVisible();
    // Honest fallback footnote appears without red error banner
    expect(screen.getByTestId("moments-fallback-note")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    // Zero localFirstBadge & zero animate-pulse
    expect(screen.queryByText(/Local-first/i)).toBeNull();
    expect(container.querySelector(".animate-pulse, .animate-ping")).toBeNull();

    // Trigger manual refresh -> sends refresh=true and enters calm generating state
    fireEvent.click(screen.getByTestId("moments-refresh-btn"));
    expect(
      await screen.findByTestId("moments-generating-banner"),
    ).toBeVisible();
    expect(screen.getByTestId("pulse-nav-generating")).toBeVisible();
    expect(requests.some((r) => r.refresh === "true")).toBe(true);

    // Advance 3000ms ticks -> polls with refresh=false until generating becomes false
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MOMENTS_GENERATING_POLL_INTERVAL_MS * 3,
      );
    });

    await waitFor(() =>
      expect(
        screen.getByRole("heading", {
          name: "Freshly synthesized brief ready.",
        }),
      ).toBeVisible(),
    );
    expect(screen.queryByTestId("moments-generating-banner")).toBeNull();
    // Verify polling never re-triggered refresh=true
    expect(requests.filter((r) => r.refresh === "true")).toHaveLength(1);
    expect(
      requests.filter((r) => r.refresh === "false").length,
    ).toBeGreaterThanOrEqual(3);
  });

  it("caps generating=true polling at 90s and shows gentle timeout guidance", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let pollCalls = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition => {
        pollCalls += 1;
        return makeEdition(tenantId, {
          generating: true,
          generation_source: "fallback",
          headline: "Still preparing brief",
        });
      },
    );

    renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(
      await screen.findByTestId("moments-generating-banner"),
    ).toBeVisible();

    // Advance past 90s cap
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MOMENTS_GENERATING_POLL_MAX_MS + 6_000);
    });

    await waitFor(() =>
      expect(screen.getByTestId("moments-generating-banner")).toHaveTextContent(
        /longer than usual/i,
      ),
    );
    const countAfterCap = pollCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MOMENTS_GENERATING_POLL_INTERVAL_MS * 3,
      );
    });
    expect(pollCalls).toBe(countAfterCap);
  });

  it("saves CurationBar preferences via PUT /curation, passes topic_signature on Less like this, and toggles overflow_moments", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const putBodies: Array<Record<string, unknown>> = [];
    const feedbackBodies: Array<Record<string, unknown>> = [];

    let curation: PersonalPulseCuration = {
      auto_nightly_enabled: true,
      focus_prompt: "Q1 launch",
      local_morning_hour: 7,
      muted_topics: ["legacy billing"],
      timezone: "Asia/Shanghai",
      updated_at: "2026-12-27T00:00:00Z",
    };

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => curation,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      (req) => {
        const body = req.body as Partial<PersonalPulseCuration>;
        putBodies.push({ ...body });
        curation = { ...curation, ...body };
        return curation;
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (req): PersonalMomentFeedbackResponse => {
        feedbackBodies.push(req.body as Record<string, unknown>);
        return {
          action: "stay_silent",
          moment_key: "moment:alex_reply",
          muted: true,
          recorded_clue: true,
          saved_to_pocket_note: false,
          updated_at: "2026-12-27T01:10:00Z",
        };
      },
    );

    renderStrictRoute(runtime, `/t/${tenantId}/moments`);

    expect(
      await screen.findByText("Reply to Alex on migration window"),
    ).toBeVisible();
    // Overflow moments collapsed by default
    expect(screen.queryByText("Minor weekly recap")).toBeNull();
    fireEvent.click(screen.getByTestId("moments-overflow-toggle"));
    expect(screen.getByText("Minor weekly recap")).toBeVisible();

    // Edit and save CurationBar
    fireEvent.click(screen.getByTestId("pulse-curation-toggle"));
    const focusInput = screen.getByTestId("pulse-curation-focus-input");
    fireEvent.change(focusInput, {
      target: { value: "Focus on Q1 launch & customer calls" },
    });
    // Restore muted topic chip
    fireEvent.click(
      screen.getByRole("button", { name: /Show topic again: legacy billing/i }),
    );
    fireEvent.click(screen.getByTestId("pulse-curation-save"));
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toMatchObject({
      auto_nightly_enabled: true,
      focus_prompt: "Focus on Q1 launch & customer calls",
      local_morning_hour: 7,
      muted_topics: [],
    });

    // Click "Less like this" -> transmits topic_signature and entity_anchors
    fireEvent.click(screen.getAllByTestId("moment-less-like-this")[0]!);
    await waitFor(() => expect(feedbackBodies).toHaveLength(1));
    expect(feedbackBodies[0]).toMatchObject({
      action: "stay_silent",
      entity_anchors: ["Design Sync"],
      moment_key: "moment:alex_reply",
      topic_signature: "topic:9f3a2b1c4d5e",
    });
    expect(await screen.findByText(/30 days/i)).toBeVisible();
  });
});

describe("Personal Pulse v2 Ideas & Goals human-language flows", () => {
  it("passes locale on Ideas query, filters by suggestion_category, uses run_prompt, and performs 1-click promote without modal", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let capturedLocale: string | null = null;
    const sentPrompts: string[] = [];
    const promoteCalls: Array<Record<string, unknown>> = [];

    const ideas: PersonalIdea[] = [
      makeIdea(tenantId, {
        id: "idea_errand",
        run_prompt: "Custom natural prompt for Alex.",
        suggestion_category: "errand",
        title: "Errand Idea",
      }),
      makeIdea(tenantId, {
        id: "idea_wiki",
        suggestion_category: "wiki_gap",
        title: "Wiki Gap Idea",
      }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (req): PersonalIdeaListResponse => {
        capturedLocale = req.query.get("locale");
        return {
          counts: { dismissed: 0, fresh: 2, incubating: 0, promoted: 0 },
          items: ideas,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
      (req) => {
        promoteCalls.push(req.body as Record<string, unknown>);
        return {
          goal: makeGoal(tenantId, {
            id: "goal_promoted_v2",
            title: "Errand Idea",
          }),
          idea: {
            ...ideas[0]!,
            promoted_goal_id: "goal_promoted_v2",
            status: "promoted" as const,
          },
        };
      },
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      actor: runtime.seed.actors[0],
      room_id: "room_another_me",
    }));
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", (req) => {
      const body = req.body as { raw_message?: string };
      sentPrompts.push(body.raw_message ?? "");
      return { id: "msg_1" };
    });
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      () => ideas[0]!,
    );

    renderStrictRoute(runtime, `/t/${tenantId}/ideas`);

    expect(await screen.findByText("Errand Idea")).toBeVisible();
    expect(screen.getByText("Wiki Gap Idea")).toBeVisible();
    expect(capturedLocale).toBe("zh-CN");
    // Zero SPK-01 or fit-score jargon
    expect(screen.queryByText(/SPK-/)).toBeNull();
    expect(screen.queryByText(/\u5951\u5408\u5ea6/)).toBeNull();

    // Filter by category
    fireEvent.click(screen.getByTestId("idea-category-wiki_gap"));
    expect(screen.queryByText("Errand Idea")).toBeNull();
    expect(screen.getByText("Wiki Gap Idea")).toBeVisible();
    fireEvent.click(screen.getByTestId("idea-category-all"));

    // Delegate uses idea.run_prompt directly
    fireEvent.click(screen.getAllByTestId("idea-delegate-btn")[0]!);
    await waitFor(() => expect(sentPrompts).toHaveLength(1));
    expect(sentPrompts[0]).toBe("Custom natural prompt for Alex.");

    // 1-click promote without opening a modal dialog
    fireEvent.click(screen.getAllByTestId("idea-promote-btn")[0]!);
    await waitFor(() => expect(promoteCalls).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(promoteCalls[0]?.contract_locked).toBe(false);
    expect(promoteCalls[0]?.locale).toBe("zh-CN");
  });

  it("renders GoalQuickCreate, coach next_step_nudge, refreshes with refresh=true, hides sha256 until Advanced constraints expanded, and handles 409 revision conflict", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const goalGetQueries: Array<{ refresh: string | null }> = [];
    const createdGoals: Array<Record<string, unknown>> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (req): PersonalGoalListResponse => {
        goalGetQueries.push({ refresh: req.query.get("refresh") });
        return {
          items: [makeGoal(tenantId)],
          recommendations: [],
          summary: {
            achieved: 0,
            active: 1,
            locked_contracts: 1,
            total_checkpoints: 2,
            verified_checkpoints: 1,
          },
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (req) => {
        const body = req.body as Record<string, unknown>;
        createdGoals.push(body);
        return makeGoal(tenantId, {
          contract_locked: false,
          id: "goal_quick_new",
          title: typeof body.title === "string" ? body.title : "",
        });
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      () =>
        teamHubErrorResponse(
          409,
          "GOAL_CONTRACT_REVISION_CONFLICT",
          "stale revision",
        ),
    );

    renderStrictRoute(runtime, `/t/${tenantId}/goals`);

    // Coach next_step_nudge visible; sha256 digest hidden while Advanced constraints is collapsed
    const nudge = await screen.findByTestId("goal-coach-nudge");
    expect(nudge).toHaveTextContent(
      "Staging is verified — ask your assistant to draft the pilot notice.",
    );
    expect(screen.queryByText("sha256:abc123456789")).toBeNull();

    // Quick create 1-line goal with contract_locked=false
    fireEvent.change(screen.getByTestId("goal-quick-create-input"), {
      target: { value: "Publish onboarding guide" },
    });
    fireEvent.click(screen.getByTestId("goal-quick-create-submit"));
    await waitFor(() => expect(createdGoals).toHaveLength(1));
    expect(createdGoals[0]).toMatchObject({
      contract_locked: false,
      title: "Publish onboarding guide",
    });

    // Refresh goals button calls GET /goals?refresh=true
    fireEvent.click(screen.getByTestId("goals-refresh-btn"));
    await waitFor(() =>
      expect(goalGetQueries.some((q) => q.refresh === "true")).toBe(true),
    );

    // Expanding Advanced constraints reveals sha256 digest & lock toggle; 409 conflict surfaces Refresh latest action
    fireEvent.click(screen.getByTestId("goal-advanced-constraints-toggle"));
    expect(screen.getByText("sha256:abc123456789")).toBeVisible();
    fireEvent.click(screen.getByTestId("goal-advanced-lock-toggle"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/changed elsewhere/i);
    expect(
      within(alert).getByRole("button", { name: "Refresh latest" }),
    ).toBeVisible();
  });
});

describe("Personal Pulse v2 Codex pre-flight hardening (StrictMode)", () => {
  it("handles prototype keys (__proto__, constructor, toString) safely on MomentsPage and isolates per-moment errors", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const runtime = createTestTeamHubRuntime();
      const tenantId = runtime.seed.tenant.id;

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-pulse/moments",
        () =>
          makeEdition(tenantId, {
            moments: [
              {
                category: "needs_you",
                evidence_refs: [],
                is_new: true,
                key: "__proto__",
                kind: "meeting_digest",
                source_label: "Meeting",
                summary: "Prototype key moment summary",
                timestamp: "2026-12-27T00:30:00Z",
                title: "Proto Moment",
              },
              {
                category: "agent_work",
                evidence_refs: [],
                is_new: false,
                key: "constructor",
                kind: "work_completed",
                source_label: "Work Items",
                summary: "Constructor key moment summary",
                timestamp: "2026-12-27T00:20:00Z",
                title: "Constructor Moment",
              },
              {
                category: "reflections",
                evidence_refs: [],
                is_new: false,
                key: "toString",
                kind: "pocket_reflection",
                source_label: "Pocket Note",
                summary: "toString key moment summary",
                timestamp: "2026-12-27T00:10:00Z",
                title: "ToString Moment",
              },
            ],
            overflow_moments: [],
          }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
        (req) => {
          const body = req.body as { readonly moment_key?: string };
          if (body.moment_key === "__proto__") {
            return teamHubErrorResponse(500, "INTERNAL", "proto failure");
          }
          return {
            action: "stay_silent",
            moment_key: body.moment_key ?? "",
            muted: true,
            recorded_clue: true,
            saved_to_pocket_note: false,
            updated_at: "2026-12-27T01:10:00Z",
          } satisfies PersonalMomentFeedbackResponse;
        },
      );

      renderStrictRoute(runtime, `/t/${tenantId}/moments`);

      const protoCard = await screen.findByTestId("moment-card-__proto__");
      const ctorCard = screen.getByTestId("moment-card-constructor");
      expect(screen.getByTestId("moment-card-toString")).toBeVisible();

      // Fail on "__proto__" moment -> alert appears inside __proto__ card
      fireEvent.click(within(protoCard).getByTestId("moment-less-like-this"));
      expect(await within(protoCard).findByRole("alert")).toBeVisible();

      // Succeed on "constructor" moment -> __proto__ card's error alert stays intact
      fireEvent.click(within(ctorCard).getByTestId("moment-less-like-this"));
      expect(await within(ctorCard).findByRole("status")).toBeVisible();
      expect(within(protoCard).getByRole("alert")).toBeVisible();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("isolates per-idea errors so Idea B succeeding never wipes Idea A failure alert, and locks delete confirmation against double-clicks", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const runtime = createTestTeamHubRuntime();
      const tenantId = runtime.seed.tenant.id;
      let deleteCalls = 0;
      let resolveDelete!: (res: unknown) => void;

      const ideas: PersonalIdea[] = [
        makeIdea(tenantId, { id: "__proto__", title: "Alpha Idea" }),
        makeIdea(tenantId, { id: "constructor", title: "Beta Idea" }),
      ];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-pulse/ideas",
        (): PersonalIdeaListResponse => ({
          counts: { dismissed: 0, fresh: 2, incubating: 0, promoted: 0 },
          items: ideas,
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
        (req) => {
          if (req.params.ideaId === "__proto__") {
            return teamHubErrorResponse(500, "INTERNAL", "promote failed");
          }
          return {
            goal: makeGoal(tenantId, {
              id: "goal_beta",
              title: "Beta Idea",
            }),
            idea: {
              ...ideas[1]!,
              promoted_goal_id: "goal_beta",
              status: "promoted" as const,
            },
          };
        },
      );
      runtime.server.on(
        "DELETE",
        "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
        async () => {
          deleteCalls += 1;
          return await new Promise((resolve) => {
            resolveDelete = resolve;
          });
        },
      );

      renderStrictRoute(runtime, `/t/${tenantId}/ideas`);

      const alphaCard = await screen.findByTestId("idea-card-__proto__");
      const betaCard = screen.getByTestId("idea-card-constructor");

      fireEvent.click(within(alphaCard).getByTestId("idea-promote-btn"));
      expect(await within(alphaCard).findByRole("alert")).toBeVisible();

      fireEvent.click(within(betaCard).getByTestId("idea-promote-btn"));
      await waitFor(() => expect(screen.getByRole("status")).toBeVisible());
      // Idea A's inline alert MUST survive Idea B's success
      expect(within(alphaCard).getByRole("alert")).toBeVisible();

      // Open delete dialog and double-click Confirm synchronously -> strictly 1 DELETE
      fireEvent.click(
        within(alphaCard).getByRole("button", { name: /Delete.*Alpha Idea/i }),
      );
      const dialog = await screen.findByRole("dialog");
      const confirmBtn = within(dialog).getByRole("button", {
        name: /^Delete$/i,
      });
      act(() => {
        confirmBtn.click();
        confirmBtn.click();
      });
      await waitFor(() => expect(deleteCalls).toBe(1));
      await act(async () => {
        resolveDelete(teamHubErrorResponse(500, "INTERNAL", "delete failed"));
        await Promise.resolve();
      });
      expect(await within(dialog).findByRole("alert")).toBeVisible();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("isolates per-goal errors across goals, locks header/delete mutations synchronously, and auto-dismisses open delete dialogs on tenant switch", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const runtime = createTestTeamHubRuntime();
      let pauseCalls = 0;
      let resolvePause!: (res: unknown) => void;

      const goalsByTenant = new Map<string, PersonalGoal[]>([
        [
          "tenant-a",
          [
            makeGoal("tenant-a", {
              contract_locked: false,
              id: "__proto__",
              title: "Goal Alpha",
            }),
            makeGoal("tenant-a", {
              contract_locked: false,
              id: "constructor",
              title: "Goal Beta",
            }),
          ],
        ],
        [
          "tenant-b",
          [
            makeGoal("tenant-b", {
              contract_locked: false,
              id: "goal_b1",
              title: "Tenant B Goal",
            }),
          ],
        ],
      ]);

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-pulse/goals",
        (req): PersonalGoalListResponse => {
          const items = goalsByTenant.get(req.params.tenantId!) ?? [];
          return {
            items,
            recommendations: [],
            summary: {
              achieved: 0,
              active: items.length,
              locked_contracts: 0,
              total_checkpoints: 2,
              verified_checkpoints: 1,
            },
          };
        },
      );
      runtime.server.on(
        "PATCH",
        "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
        async (req) => {
          if (req.params.goalId === "__proto__") {
            pauseCalls += 1;
            return await new Promise((resolve) => {
              resolvePause = resolve;
            });
          }
          return makeGoal(req.params.tenantId!, {
            contract_locked: false,
            id: req.params.goalId!,
            status: "paused",
            title: "Goal Beta",
          });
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

      const inspector = await screen.findByTestId("goal-coach-inspector");
      const pauseBtn = within(inspector).getByRole("button", {
        name: "Pause",
      });
      act(() => {
        pauseBtn.click();
        pauseBtn.click();
      });
      await waitFor(() => expect(pauseCalls).toBe(1));

      await act(async () => {
        resolvePause(teamHubErrorResponse(500, "INTERNAL", "alpha failed"));
        await Promise.resolve();
      });
      expect(await within(inspector).findByRole("alert")).toBeVisible();

      // Switch to Goal Beta and succeed -> Goal Alpha's error stays preserved when switching back
      fireEvent.click(screen.getByRole("button", { name: /Goal Beta/i }));
      const betaInspector = await screen.findByTestId("goal-coach-inspector");
      expect(within(betaInspector).queryByRole("alert")).toBeNull();
      fireEvent.click(
        within(betaInspector).getByRole("button", { name: "Pause" }),
      );
      await waitFor(() =>
        expect(within(betaInspector).queryByRole("alert")).toBeNull(),
      );

      fireEvent.click(screen.getByRole("button", { name: /Goal Alpha/i }));
      expect(
        await within(screen.getByTestId("goal-coach-inspector")).findByRole(
          "alert",
        ),
      ).toBeVisible();

      // Open Delete ConfirmDialog on Tenant A, then switch to Tenant B -> dialog auto-dismisses
      fireEvent.click(
        within(screen.getByTestId("goal-coach-inspector")).getByRole("button", {
          name: /Delete goal/i,
        }),
      );
      expect(await screen.findByRole("dialog")).toBeVisible();

      await act(async () => {
        await router.navigate("/t/tenant-b/goals");
      });
      expect(
        (await screen.findAllByRole("heading", { name: "Tenant B Goal" }))
          .length,
      ).toBeGreaterThan(0);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
