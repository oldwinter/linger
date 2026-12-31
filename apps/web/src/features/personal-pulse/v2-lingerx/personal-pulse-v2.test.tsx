import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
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
import {
  clearTeamHubQueries,
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import {
  collectVoiceElements,
  voiceClick,
} from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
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

function seedTestAuth(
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

function makeCuration(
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
    expect(putBodies[0]).toEqual({
      focus_prompt: "Focus on Q1 launch & customer calls",
      muted_topics: [],
    });
    expect(curation).toMatchObject({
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
      seedTestAuth(queryClient, runtime);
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

function makeTestSession(id: string, accountId: string) {
  return {
    account_id: accountId,
    created_at: "2026-12-27T00:00:00Z",
    expires_at: "2027-01-27T00:00:00Z",
    id,
    identity: {
      account: {
        created_at: "2026-12-01T00:00:00Z",
        display_name: `User ${accountId}`,
        email: `${accountId}@example.test`,
        id: accountId,
        updated_at: "2026-12-01T00:00:00Z",
      },
      actors: [],
    },
  };
}

describe("Personal Pulse v2 R2 closure regressions (P1-P3 under StrictMode)", () => {
  it("P1-1: isolates same-tenant session switches, closes Delete dialogs, drops late post-clear refreshes, and ignores 300s GC / initial hydration", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let currentAccount = "acc-a";
    const deletedIdeaIds: string[] = [];
    const deletedGoalIds: string[] = [];
    let resolveSessionAMomentsRefresh!: (res: PersonalMomentsEdition) => void;
    let resolveSessionAGoalsRefresh!: (res: PersonalGoalListResponse) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [
          makeIdea(tenantId, {
            id: `idea_${currentAccount}`,
            title: `Private Idea ${currentAccount}`,
          }),
        ],
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      (req) => {
        deletedIdeaIds.push(`${currentAccount}:${req.params.ideaId}`);
        return new Response(null, { status: 204 });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async (req): Promise<PersonalGoalListResponse> => {
        if (req.query.get("refresh") === "true" && currentAccount === "acc-a") {
          return await new Promise<PersonalGoalListResponse>((resolve) => {
            resolveSessionAGoalsRefresh = resolve;
          });
        }
        return {
          items: [
            makeGoal(tenantId, {
              id: `goal_${currentAccount}`,
              title: `Private Goal ${currentAccount}`,
            }),
          ],
          recommendations: [],
          summary: {
            achieved: 0,
            active: 1,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      (req) => {
        deletedGoalIds.push(`${currentAccount}:${req.params.goalId}`);
        return new Response(null, { status: 204 });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      async (req) => {
        if (req.query.get("refresh") === "true" && currentAccount === "acc-a") {
          return await new Promise<PersonalMomentsEdition>((resolve) => {
            resolveSessionAMomentsRefresh = resolve;
          });
        }
        return makeEdition(tenantId, {
          headline: `Moments for ${currentAccount}`,
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 300_000, retry: false },
      },
    });
    queryClient.setQueryData(
      teamHubSessionQueryKey,
      makeTestSession("sess-a", "acc-a"),
    );

    // 1. Passive observer pins session across 300s GC window so open Delete dialog stays usable,
    // while a same-tenant account switch immediately closes the dialog and blocks retained clicks.
    const ideaView = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const ideaCardA = await screen.findByTestId("idea-card-idea_acc-a");
    fireEvent.click(
      within(ideaCardA).getByRole("button", {
        name: /Delete.*Private Idea acc-a/i,
      }),
    );
    expect(await screen.findByRole("dialog")).toBeVisible();

    // Real same-tenant account switch (s1 -> s2): even firing the retained Session-A
    // confirm button synchronously BEFORE React unmounts the dialog MUST emit 0 DELETEs,
    // auto-dismiss the dialog, and load acc-b data cleanly.
    const retainedIdeaConfirmBtn = within(screen.getByRole("dialog")).getByRole(
      "button",
      { name: /Delete/i },
    );
    currentAccount = "acc-b";
    act(() => {
      queryClient.setQueryData(
        teamHubSessionQueryKey,
        makeTestSession("sess-b", "acc-b"),
      );
      retainedIdeaConfirmBtn.click();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("Private Idea acc-b")).toBeVisible();
    expect(screen.queryByText("Private Idea acc-a")).toBeNull();
    expect(deletedIdeaIds).toEqual([]);
    ideaView.unmount();

    // Same retained-callback + session-switch Delete guard on GoalsPage
    currentAccount = "acc-a";
    queryClient.clear();
    queryClient.setQueryData(
      teamHubSessionQueryKey,
      makeTestSession("sess-a-goal-del", "acc-a"),
    );
    const goalDeleteView = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const goalInspectorA = await screen.findByTestId("goal-coach-inspector");
    fireEvent.click(
      within(goalInspectorA).getByRole("button", { name: /Delete goal/i }),
    );
    const goalDialog = await screen.findByRole("dialog");
    const retainedGoalConfirmBtn = within(goalDialog).getByRole("button", {
      name: /Delete/i,
    });
    currentAccount = "acc-b";
    act(() => {
      queryClient.setQueryData(
        teamHubSessionQueryKey,
        makeTestSession("sess-b-goal-del", "acc-b"),
      );
      retainedGoalConfirmBtn.click();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      (await screen.findAllByRole("heading", { name: "Private Goal acc-b" }))
        .length,
    ).toBeGreaterThan(0);
    expect(deletedGoalIds).toEqual([]);
    goalDeleteView.unmount();

    // 2. Late Session-A Moments & Goals refreshes resolving after unmount + queryClient.clear() MUST NOT overwrite Session B
    currentAccount = "acc-a";
    queryClient.clear();
    queryClient.setQueryData(
      teamHubSessionQueryKey,
      makeTestSession("sess-a2", "acc-a"),
    );

    const momentsA = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/moments`]}>
              <Routes>
                <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(await screen.findByText("Moments for acc-a")).toBeVisible();
    fireEvent.click(screen.getByTestId("moments-refresh-btn"));
    await waitFor(() => expect(resolveSessionAMomentsRefresh).toBeDefined());
    momentsA.unmount();

    const goalsA = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      (await screen.findAllByRole("heading", { name: "Private Goal acc-a" }))
        .length,
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("goals-refresh-btn"));
    await waitFor(() => expect(resolveSessionAGoalsRefresh).toBeDefined());
    goalsA.unmount();

    // Clear QueryClient (sign out) and mount Session B
    currentAccount = "acc-b";
    act(() => {
      clearTeamHubQueries(queryClient);
      queryClient.clear();
      queryClient.setQueryData(
        teamHubSessionQueryKey,
        makeTestSession("sess-b2", "acc-b"),
      );
    });

    const momentsB = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/moments`]}>
              <Routes>
                <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(await screen.findByText("Moments for acc-b")).toBeVisible();

    await act(async () => {
      resolveSessionAMomentsRefresh(
        makeEdition(tenantId, { headline: "Stale Session A Moments" }),
      );
      await Promise.resolve();
    });
    expect(screen.getByText("Moments for acc-b")).toBeVisible();
    expect(screen.queryByText("Stale Session A Moments")).toBeNull();
    momentsB.unmount();

    const goalsB = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      (await screen.findAllByRole("heading", { name: "Private Goal acc-b" }))
        .length,
    ).toBeGreaterThan(0);

    await act(async () => {
      resolveSessionAGoalsRefresh({
        items: [
          makeGoal(tenantId, {
            id: "goal_stale_a",
            title: "Stale Session A Goal",
          }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 1,
          verified_checkpoints: 0,
        },
      });
      await Promise.resolve();
    });
    expect(
      screen.getAllByRole("heading", { name: "Private Goal acc-b" }).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("Stale Session A Goal")).toBeNull();
    expect(deletedGoalIds).toEqual([]);
    goalsB.unmount();
  });

  it("P1-2: stale Goal brief and boundary drafts submit captured revision 1 instead of refetched revision 2 and show reconciliation warning", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let liveRev = 1;
    const patchBodies: Array<Record<string, unknown>> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [
          makeGoal(tenantId, {
            boundaries: {
              budget_cap: `Budget rev ${liveRev}`,
              write_policy: `Policy rev ${liveRev}`,
            },
            contract_locked: false,
            contract_revision: liveRev,
            id: "goal_rev_test",
            title: `Goal rev ${liveRev}`,
          }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 2,
          verified_checkpoints: 1,
        },
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      (req) => {
        patchBodies.push(req.body as Record<string, unknown>);
        return teamHubErrorResponse(
          409,
          "GOAL_CONTRACT_REVISION_CONFLICT",
          "stale",
        );
      },
    );

    renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    const inspector = await screen.findByTestId("goal-coach-inspector");

    // Open brief editor on rev 1
    fireEvent.click(
      within(inspector).getByRole("button", { name: /Edit brief/i }),
    );
    // Open boundaries editor on rev 1
    fireEvent.click(screen.getByTestId("goal-advanced-constraints-toggle"));
    fireEvent.click(screen.getByTestId("goal-boundaries-edit-btn"));

    // Server advances goal to rev 2 and page refreshes
    liveRev = 2;
    fireEvent.click(screen.getByTestId("goals-refresh-btn"));
    expect(
      await within(inspector).findByRole("heading", { name: "Goal rev 2" }),
    ).toBeVisible();

    // Both editors surface stale revision warnings
    expect(within(inspector).getAllByText(/Revision #1 → #2/i).length).toBe(2);

    // Submitting either draft MUST send expected_contract_revision: 1 (NEVER 2)
    const saveButtons = within(inspector).getAllByRole("button", {
      name: /^Save$/i,
    });
    fireEvent.click(saveButtons[0]!);
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]?.expected_contract_revision).toBe(1);

    fireEvent.click(saveButtons[1]!);
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]?.expected_contract_revision).toBe(1);
  });

  it("P1-3: gates CurationBar editing until GET succeeds and preserves disabled schedule, hour 11, and muted topics when editing only focus_prompt", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveCuration!: (res: PersonalPulseCuration) => void;
    const putBodies: Array<Record<string, unknown>> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      async () =>
        await new Promise<PersonalPulseCuration>((resolve) => {
          resolveCuration = resolve;
        }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      (req) => {
        const body = req.body as Record<string, unknown>;
        putBodies.push(body);
        return {
          auto_nightly_enabled: false,
          focus_prompt:
            typeof body.focus_prompt === "string" ? body.focus_prompt : "",
          local_morning_hour: 11,
          muted_topics: ["topic-x"],
          timezone: "Asia/Shanghai",
          updated_at: "2026-12-27T02:00:00Z",
        };
      },
    );

    renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(
      await screen.findByText("Reply to Alex on migration window"),
    ).toBeVisible();

    // Before GET /curation resolves, toggle button MUST be disabled and emit 0 PUTs
    const toggleBtn = screen.getByTestId("pulse-curation-toggle");
    expect(toggleBtn).toBeDisabled();
    fireEvent.click(toggleBtn);
    expect(screen.queryByTestId("pulse-curation-focus-input")).toBeNull();
    expect(putBodies).toHaveLength(0);

    // Hydrate non-default server curation preferences
    await act(async () => {
      resolveCuration({
        auto_nightly_enabled: false,
        focus_prompt: "Initial focus",
        local_morning_hour: 11,
        muted_topics: ["topic-x"],
        timezone: "Asia/Shanghai",
        updated_at: "2026-12-27T00:00:00Z",
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(toggleBtn).not.toBeDisabled());
    fireEvent.click(toggleBtn);
    fireEvent.change(screen.getByTestId("pulse-curation-focus-input"), {
      target: { value: "Only focus changed" },
    });
    fireEvent.click(screen.getByTestId("pulse-curation-save"));

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({ focus_prompt: "Only focus changed" });
    expect(putBodies[0]).not.toHaveProperty("auto_nightly_enabled");
    expect(putBodies[0]).not.toHaveProperty("local_morning_hour");
    expect(putBodies[0]).not.toHaveProperty("muted_topics");
  });

  it("P1-4: includes all 4 Goal execution boundaries in outgoing steering messages for locked goals", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const sentMessages: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [
          makeGoal(tenantId, {
            boundaries: {
              budget_cap: "Max $25 per run",
              notes: "Always confirm external recipients",
              quiet_hours: "22:00-08:00",
              write_policy: "Local draft only",
            },
            contract_locked: true,
            id: "goal_locked_steer",
            title: "Locked Launch Goal",
          }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 1,
          total_checkpoints: 2,
          verified_checkpoints: 1,
        },
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      actor: runtime.seed.actors[0],
      room_id: "room_steer_boundaries",
    }));
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", (req) => {
      sentMessages.push(
        String((req.body as { raw_message?: string }).raw_message ?? ""),
      );
      return { id: "msg_steer_1" };
    });
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      () => makeGoal(tenantId, { id: "goal_locked_steer" }),
    );

    renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    const inspector = await screen.findByTestId("goal-coach-inspector");
    const steerInput = within(inspector).getByPlaceholderText(
      /Tell your assistant how to adjust/i,
    );
    fireEvent.change(steerInput, {
      target: { value: "Prepare pilot rollout note" },
    });
    fireEvent.click(
      within(inspector).getByRole("button", { name: /Send to assistant/i }),
    );

    await waitFor(() => expect(sentMessages).toHaveLength(1));
    expect(sentMessages[0]).toContain("Local draft only");
    expect(sentMessages[0]).toContain("Max $25 per run");
    expect(sentMessages[0]).toContain("22:00-08:00");
    expect(sentMessages[0]).toContain("Always confirm external recipients");
    expect(sentMessages[0]).toContain("Prepare pilot rollout note");
  });

  it("P1-5: Moments delegation CTA carries data-voice-risk='never' and is blocked from the ordinary voice-ui-bridge pipeline", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let messagePosts = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      actor: runtime.seed.actors[0],
      room_id: "room_voice_block",
    }));
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", () => {
      messagePosts += 1;
      return { id: "msg_blocked" };
    });

    renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    const delegateBtn = await screen.findByTestId("moment-primary-delegate");
    expect(delegateBtn).toHaveAttribute("data-voice-risk", "never");

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(10, 10, 120, 32));
    try {
      const offered = collectVoiceElements();
      expect(
        offered.find((item) =>
          item.name.includes("Draft reply with assistant"),
        ),
      ).toBeUndefined();
      for (const item of offered) {
        if (item.name.includes("Draft reply")) {
          voiceClick(item.id);
        }
      }
      expect(messagePosts).toBe(0);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("P1-6: invalidates permanent-rule draft and notices across date switches even when moment keys are reused", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const feedbackCalls: Array<Record<string, unknown>> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (req) => {
        const day = req.query.get("day") ?? "today";
        return makeEdition(tenantId, {
          moments: [
            {
              category: "needs_you",
              evidence_refs: [],
              is_new: true,
              key: "k1",
              kind: "meeting_digest",
              source_label: "Meetings",
              summary: `Summary for ${day}`,
              timestamp: "2026-12-27T00:30:00Z",
              title: `Title for ${day}`,
              topic_signature: `topic:${day}`,
            },
          ],
          overflow_moments: [],
          reference_day: day,
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (req): PersonalMomentFeedbackResponse => {
        const body = req.body as Record<string, unknown>;
        feedbackCalls.push(body);
        return {
          action: "stay_silent",
          moment_key: "k1",
          muted: true,
          recorded_clue: true,
          saved_to_pocket_note: false,
          updated_at: "2026-12-27T01:10:00Z",
        };
      },
    );

    renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    const cardDay1 = await screen.findByTestId("moment-card-k1");
    fireEvent.click(within(cardDay1).getByTestId("moment-less-like-this"));
    const saveRuleBtn = await within(cardDay1).findByRole("button", {
      name: /Keep as standing rule/i,
    });
    fireEvent.click(saveRuleBtn);
    const ruleInput = within(cardDay1).getByPlaceholderText(/Standing rule/i);
    fireEvent.change(ruleInput, { target: { value: "Day 1 custom rule" } });

    // Navigate to previous day (same moment key "k1") -> draft & notice MUST be cleared
    fireEvent.click(screen.getByRole("button", { name: /Previous day/i }));
    await waitFor(() =>
      expect(screen.queryByPlaceholderText(/Standing rule/i)).toBeNull(),
    );
    expect(screen.queryByDisplayValue("Day 1 custom rule")).toBeNull();
    expect(feedbackCalls).toHaveLength(1);
  });

  it("P2-1: drops deferred Goals refresh after Goal deletion and drops older Moments refresh after remount", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let goalsStore = [
      makeGoal(tenantId, { id: "goal_del", title: "Goal To Delete" }),
      makeGoal(tenantId, { id: "goal_keep", title: "Goal To Keep" }),
    ];
    let resolveDeferredGoalRefresh!: (res: PersonalGoalListResponse) => void;
    let momentsRefreshCount = 0;
    let resolveOldMomentsRefresh!: (res: PersonalMomentsEdition) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async (req): Promise<PersonalGoalListResponse> => {
        if (req.query.get("refresh") === "true") {
          return await new Promise<PersonalGoalListResponse>((resolve) => {
            resolveDeferredGoalRefresh = resolve;
          });
        }
        return {
          items: [...goalsStore],
          recommendations: [],
          summary: {
            achieved: 0,
            active: goalsStore.length,
            locked_contracts: 0,
            total_checkpoints: 2,
            verified_checkpoints: 1,
          },
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      (req) => {
        goalsStore = goalsStore.filter((g) => g.id !== req.params.goalId);
        return new Response(null, { status: 204 });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      async (req) => {
        if (req.query.get("refresh") === "true") {
          momentsRefreshCount += 1;
          if (momentsRefreshCount === 1) {
            return await new Promise<PersonalMomentsEdition>((resolve) => {
              resolveOldMomentsRefresh = resolve;
            });
          }
          return makeEdition(tenantId, { headline: "Newer Refresh Edition 2" });
        }
        return makeEdition(tenantId, { headline: "Initial Edition" });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime);

    // 1. Goals deferred refresh vs Goal delete
    const goalsView = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      (await screen.findAllByRole("heading", { name: "Goal To Delete" }))
        .length,
    ).toBeGreaterThan(0);

    // Start deferred Goals refresh (includes Goal To Delete)
    fireEvent.click(screen.getByTestId("goals-refresh-btn"));
    await waitFor(() => expect(resolveDeferredGoalRefresh).toBeDefined());

    // Delete Goal To Delete while refresh is still in flight
    fireEvent.click(
      within(screen.getByTestId("goal-coach-inspector")).getByRole("button", {
        name: /Delete goal/i,
      }),
    );
    const dlg = await screen.findByRole("dialog");
    fireEvent.click(within(dlg).getByRole("button", { name: /Delete goal/i }));
    await waitFor(() =>
      expect(screen.queryByText("Goal To Delete")).toBeNull(),
    );

    // Now resolve the earlier deferred refresh containing Goal To Delete -> MUST NOT resurrect it!
    await act(async () => {
      resolveDeferredGoalRefresh({
        items: [
          makeGoal(tenantId, { id: "goal_del", title: "Goal To Delete" }),
          makeGoal(tenantId, { id: "goal_keep", title: "Goal To Keep" }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 2,
          locked_contracts: 0,
          total_checkpoints: 2,
          verified_checkpoints: 1,
        },
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("Goal To Delete")).toBeNull();
    expect(
      screen.getAllByRole("heading", { name: "Goal To Keep" }).length,
    ).toBeGreaterThan(0);
    goalsView.unmount();

    // 2. Remounted Moments refresh ordering
    const momentsView1 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/moments`]}>
              <Routes>
                <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(await screen.findByText("Initial Edition")).toBeVisible();
    fireEvent.click(screen.getByTestId("moments-refresh-btn"));
    await waitFor(() => expect(resolveOldMomentsRefresh).toBeDefined());
    momentsView1.unmount();

    const momentsView2 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/moments`]}>
              <Routes>
                <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    fireEvent.click(await screen.findByTestId("moments-refresh-btn"));
    expect(await screen.findByText("Newer Refresh Edition 2")).toBeVisible();

    // Older refresh resolves late -> MUST NOT replace Edition 2
    await act(async () => {
      resolveOldMomentsRefresh(
        makeEdition(tenantId, { headline: "Stale Refresh Edition 1" }),
      );
      await Promise.resolve();
    });
    expect(screen.getByText("Newer Refresh Edition 2")).toBeVisible();
    expect(screen.queryByText("Stale Refresh Edition 1")).toBeNull();
    momentsView2.unmount();
  });

  it("P2-2: shares synchronous locks across checkpoint verify + evidence confirm and across Idea promote + dismiss", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let goalPatchCount = 0;
    let ideaWriteCount = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [
          makeGoal(tenantId, { contract_locked: false, id: "goal_lock_pair" }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 2,
          verified_checkpoints: 1,
        },
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      async () => {
        goalPatchCount += 1;
        await new Promise((r) => setTimeout(r, 30));
        return makeGoal(tenantId, { id: "goal_lock_pair" });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [makeIdea(tenantId, { id: "idea_pair", title: "Pair Idea" })],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
      async () => {
        ideaWriteCount += 1;
        await new Promise((r) => setTimeout(r, 30));
        return {
          goal: makeGoal(tenantId, { id: "goal_from_pair" }),
          idea: makeIdea(tenantId, { id: "idea_pair", status: "promoted" }),
        };
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      async () => {
        ideaWriteCount += 1;
        await new Promise((r) => setTimeout(r, 30));
        return makeIdea(tenantId, { id: "idea_pair", status: "dismissed" });
      },
    );

    // 1. Same-tick checkpoint verify + advanced evidence confirm -> strictly 1 PATCH
    const goalsView = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    const inspector = await screen.findByTestId("goal-coach-inspector");
    fireEvent.click(screen.getByTestId("goal-advanced-constraints-toggle"));
    const openEvidenceBtn = within(
      screen.getByTestId("goal-advanced-constraints"),
    ).getByRole("button", { name: "Mark checked" });
    fireEvent.click(openEvidenceBtn);

    const milestoneCheckbox = within(inspector).getByRole("button", {
      name: /Verify checkpoint.*Notify pilot users/i,
    });
    const confirmEvidenceBtn = within(
      screen.getByTestId("goal-advanced-constraints"),
    ).getByRole("button", { name: "Mark checked" });

    act(() => {
      milestoneCheckbox.click();
      confirmEvidenceBtn.click();
    });
    await waitFor(() => expect(goalPatchCount).toBe(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(goalPatchCount).toBe(1);
    goalsView.unmount();

    // 2. Same-tick Idea promote + dismiss -> strictly 1 write
    const ideasView = renderStrictRoute(runtime, `/t/${tenantId}/ideas`);
    const ideaCard = await screen.findByTestId("idea-card-idea_pair");
    const promoteBtn = within(ideaCard).getByTestId("idea-promote-btn");
    const dismissBtn = within(ideaCard).getByTestId("idea-dismiss-btn");

    act(() => {
      promoteBtn.click();
      dismissBtn.click();
    });
    await waitFor(() => expect(ideaWriteCount).toBe(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(ideaWriteCount).toBe(1);
    ideasView.unmount();
  });

  it("P2-3: preserves newer drafts in Ideas quick-capture, Idea inline edit switch (A -> B), and GoalQuickCreate during in-flight saves", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveCapture!: (res: PersonalIdea) => void;
    let resolveEditA!: (res: PersonalIdea) => void;
    let resolveGoalCreate!: (res: PersonalGoal) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 2, incubating: 0, promoted: 0 },
        items: [
          makeIdea(tenantId, { id: "idea_a", title: "Idea A" }),
          makeIdea(tenantId, { id: "idea_b", title: "Idea B" }),
        ],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      async () =>
        await new Promise<PersonalIdea>((resolve) => {
          resolveCapture = resolve;
        }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      async () =>
        await new Promise<PersonalIdea>((resolve) => {
          resolveEditA = resolve;
        }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [makeGoal(tenantId)],
        recommendations: [],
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
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async () =>
        await new Promise<PersonalGoal>((resolve) => {
          resolveGoalCreate = resolve;
        }),
    );

    const ideasView = renderStrictRoute(runtime, `/t/${tenantId}/ideas`);
    expect(await screen.findByText("Idea A")).toBeVisible();

    // 1. Typing 2nd idea while 1st quick-capture is in flight preserves 2nd text
    const captureInput = screen.getByTestId("ideas-capture-input");
    fireEvent.change(captureInput, { target: { value: "First capture" } });
    fireEvent.click(screen.getByTestId("ideas-capture-submit"));
    await waitFor(() => expect(resolveCapture).toBeDefined());
    fireEvent.change(captureInput, {
      target: { value: "Second capture draft" },
    });

    await act(async () => {
      resolveCapture(
        makeIdea(tenantId, { id: "idea_new", title: "First capture" }),
      );
      await Promise.resolve();
    });
    expect(captureInput).toHaveValue("Second capture draft");

    // 2. Saving Idea A while switching editor to Idea B preserves Idea B's editor
    const cardA = screen.getByTestId("idea-card-idea_a");
    const cardB = screen.getByTestId("idea-card-idea_b");
    fireEvent.click(
      within(cardA).getByRole("button", { name: /Edit.*Idea A/i }),
    );
    fireEvent.click(within(cardA).getByRole("button", { name: /^Save$/i }));
    await waitFor(() => expect(resolveEditA).toBeDefined());

    fireEvent.click(
      within(cardB).getByRole("button", { name: /Edit.*Idea B/i }),
    );
    expect(within(cardB).getByDisplayValue("Idea B")).toBeVisible();

    await act(async () => {
      resolveEditA(makeIdea(tenantId, { id: "idea_a", title: "Idea A" }));
      await Promise.resolve();
    });
    expect(within(cardB).getByDisplayValue("Idea B")).toBeVisible();
    ideasView.unmount();

    // 3. Typing 2nd goal while 1st GoalQuickCreate is in flight preserves 2nd goal text
    const goalsView = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    const goalInput = await screen.findByTestId("goal-quick-create-input");
    fireEvent.change(goalInput, { target: { value: "First Goal" } });
    fireEvent.click(screen.getByTestId("goal-quick-create-submit"));
    await waitFor(() => expect(resolveGoalCreate).toBeDefined());
    fireEvent.change(goalInput, { target: { value: "Second Goal Draft" } });

    await act(async () => {
      resolveGoalCreate(
        makeGoal(tenantId, { id: "goal_new_1", title: "First Goal" }),
      );
      await Promise.resolve();
    });
    expect(goalInput).toHaveValue("Second Goal Draft");
    goalsView.unmount();
  });

  it("P2-4, P2-6 & P2-7: handles malformed scalar fields, blocks cross-tenant nav recommendations, enforces 5-card primary cap, and renders overflow-only editions", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = "tenant-a";

    // Overflow-only edition + malformed scalar fields + numeric reference_day + cross-tenant route
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => ({
        dreaming_rules: [],
        edition_slot: "morning",
        focus_priorities: [],
        generated_at: { broken: true },
        headline: { broken: true },
        metrics: {
          active_goals: 0,
          active_proactive_rules: 0,
          completed_work_items: 0,
          fresh_ideas: 0,
          locked_contracts: 0,
          verified_checkpoints: 0,
        },
        moments: [],
        overflow_moments: [
          {
            category: "reflections",
            evidence_refs: [
              {
                date: { nested: 1 },
                kind: "meeting",
                label: "Valid Source",
              },
              {
                kind: "meeting",
                label: { nested: "bad" },
              },
            ],
            is_new: false,
            key: "overflow_only_1",
            kind: "pocket_reflection",
            recommended_action: {
              action_kind: "open",
              label: "Cross Tenant Link",
              route_path: "/t/tenant-b/goals",
            },
            route_path: "/t/tenant-b/goals",
            source_label: { bad: "label" },
            summary: { bad: "summary" },
            timestamp: { bad: "ts" },
            title: "Valid Overflow Card",
          },
        ],
        reference_day: 20261228,
        summary_narration: { bad: "narration" },
      }),
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    // Overflow-only edition renders toggle instead of empty state
    const toggle = await screen.findByTestId("moments-overflow-toggle");
    expect(toggle).toBeVisible();
    fireEvent.click(toggle);
    const card = screen.getByTestId("moment-card-overflow_only_1");
    expect(within(card).getByText("Valid Overflow Card")).toBeVisible();
    // Cross-tenant link (/t/tenant-b/goals in tenant-a) MUST NOT render an active link
    expect(
      within(card).queryByRole("link", { name: /Cross Tenant Link/i }),
    ).toBeNull();
    view.unmount();

    // Direct model tests for P2-6 tenant equality & P2-7 primary cap
    expect(
      resolveSafePulseRoutePath("/t/tenant-b/goals", {
        currentTenantId: "tenant-a",
      }),
    ).toBeNull();
    expect(
      resolveSafePulseRoutePath("/t/tenant-a/goals", {
        currentTenantId: "tenant-a",
      }),
    ).toBe("/t/tenant-a/goals");

    // 7 primary cards -> top 5 stay in primary list, 2 roll into overflow
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () =>
        makeEdition(tenantId, {
          moments: Array.from({ length: 7 }, (_, i) => ({
            category: "agent_work" as const,
            evidence_refs: [],
            is_new: false,
            key: `m_${i + 1}`,
            kind: "work_completed" as const,
            source_label: "Tasks",
            summary: `Summary ${i + 1}`,
            timestamp: "2026-12-27T00:00:00Z",
            title: `Card ${i + 1}`,
          })),
          overflow_moments: [],
        }),
    );
    const capView = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(await screen.findByTestId("moment-card-m_5")).toBeVisible();
    expect(screen.queryByTestId("moment-card-m_6")).toBeNull();
    expect(screen.getByTestId("moments-overflow-toggle")).toBeVisible();
    capView.unmount();
  });

  it("P2-5, P3-2 & P3-4: enforces frozen OpenAPI length/count limits, distinguishes linked-task statuses, and aligns zh-CN guardrails copy to assistant", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ideaCreateBodies: Array<Record<string, unknown>> = [];
    const promoteBodies: Array<Record<string, unknown>> = [];
    const goalCreateBodies: Array<Record<string, unknown>> = [];

    // P2-5 anchor truncation (160 chars -> <= 120)
    const longAnchor = "A".repeat(160);
    const scope = extractMomentFeedbackScope({
      category: "needs_you",
      evidence_refs: [{ kind: "meeting", label: longAnchor }],
      key: "m_anchor",
      kind: "meeting_digest",
      source_label: "Meetings",
      summary: "s",
      timestamp: "2026-12-27T00:00:00Z",
      title: "t",
    });
    expect(scope.entityAnchors).toHaveLength(1);
    expect(Array.from(scope.entityAnchors![0]!).length).toBeLessThanOrEqual(
      120,
    );

    // P3-4 zh-CN guardrails uses localized assistant term instead of Agent
    expect(
      pulseV2Zh.personalPulseV2Lingerx.goalAdvancedLockDescription,
    ).toContain("\u52a9\u624b");
    expect(
      pulseV2Zh.personalPulseV2Lingerx.goalAdvancedLockDescription,
    ).not.toContain("Agent");

    const longStep320 = "S".repeat(320);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [
          makeIdea(tenantId, {
            id: "idea_long_step",
            suggested_first_step: longStep320,
            title: "Long Step Idea",
          }),
        ],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (req) => {
        ideaCreateBodies.push(req.body as Record<string, unknown>);
        return makeIdea(tenantId, { id: "idea_tags_created" });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
      (req) => {
        promoteBodies.push(req.body as Record<string, unknown>);
        return {
          goal: makeGoal(tenantId, { id: "goal_promoted_trunc" }),
          idea: makeIdea(tenantId, {
            id: "idea_long_step",
            status: "promoted",
          }),
        };
      },
    );

    const ideasView = renderStrictRoute(runtime, `/t/${tenantId}/ideas`);
    expect(await screen.findByText("Long Step Idea")).toBeVisible();

    // 33-char tag in capture -> truncated <= 32 chars
    fireEvent.click(screen.getByRole("button", { name: /Add details/i }));
    fireEvent.change(screen.getByTestId("ideas-capture-input"), {
      target: { value: "Tag Length Check" },
    });
    const tagsInput = screen.getByPlaceholderText(/Tags/i);
    fireEvent.change(tagsInput, {
      target: { value: `${"t".repeat(33)}, second-tag` },
    });
    fireEvent.click(screen.getByTestId("ideas-capture-submit"));
    await waitFor(() => expect(ideaCreateBodies).toHaveLength(1));
    const submittedTags = ideaCreateBodies[0]?.tags as string[];
    expect(submittedTags).toHaveLength(2);
    expect(Array.from(submittedTags[0]!).length).toBeLessThanOrEqual(32);

    // 320-char suggested_first_step on promote -> checkpoint title <= 180 chars
    fireEvent.click(screen.getByTestId("idea-promote-btn"));
    await waitFor(() => expect(promoteBodies).toHaveLength(1));
    const promotedCheckpoints = promoteBodies[0]?.checkpoints as Array<{
      title: string;
    }>;
    expect(promotedCheckpoints).toHaveLength(1);
    expect(
      Array.from(promotedCheckpoints[0]!.title).length,
    ).toBeLessThanOrEqual(180);
    ideasView.unmount();

    // 25 checkpoints (including 320-char line) in GoalQuickCreate + P3-2 linked-task statuses
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [
          makeGoal(tenantId, {
            id: "goal_statuses",
            linked_work_item_ids: [
              "wi_done",
              "wi_closed",
              "wi_wait",
              "wi_approve",
            ],
            linked_work_items: [
              {
                id: "wi_done",
                kind: "issue",
                number: 1,
                priority: "medium",
                resolution: "completed",
                state: "resolved",
                title: "Task Completed",
                updated_at: "2026-12-27T00:00:00Z",
              },
              {
                id: "wi_closed",
                kind: "issue",
                number: 2,
                priority: "medium",
                resolution: "not_planned",
                state: "resolved",
                title: "Task Closed",
                updated_at: "2026-12-27T00:00:00Z",
              },
              {
                id: "wi_wait",
                kind: "issue",
                number: 3,
                priority: "medium",
                state: "waiting",
                title: "Task Waiting",
                updated_at: "2026-12-27T00:00:00Z",
              },
              {
                execution_status: "waiting_for_approval",
                id: "wi_approve",
                kind: "issue",
                number: 4,
                priority: "medium",
                state: "waiting",
                title: "Task Approval",
                updated_at: "2026-12-27T00:00:00Z",
              },
            ],
          }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 2,
          verified_checkpoints: 1,
        },
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (req) => {
        goalCreateBodies.push(req.body as Record<string, unknown>);
        return makeGoal(tenantId, { id: "goal_25_steps" });
      },
    );

    const goalsView = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    const inspector = await screen.findByTestId("goal-coach-inspector");

    // P3-2: 4 distinct linked-task status badges
    expect(within(inspector).getByText("Done")).toBeVisible();
    expect(within(inspector).getByText("Closed")).toBeVisible();
    expect(within(inspector).getByText("Waiting")).toBeVisible();
    expect(
      within(inspector).getByText("Needs your confirmation"),
    ).toBeVisible();

    // P2-5: 25 checkpoints (1st has 320 chars) -> capped at 24 items, each <= 180 chars
    fireEvent.click(
      screen.getByRole("button", { name: /Add timeline & steps/i }),
    );
    fireEvent.change(screen.getByTestId("goal-quick-create-input"), {
      target: { value: "25 Steps Goal" },
    });
    const stepsArea = screen.getByPlaceholderText(/Key steps, one per line/i);
    const lines25 = [
      "C".repeat(320),
      ...Array.from({ length: 24 }, (_, idx) => `Step ${idx + 2}`),
    ].join("\n");
    fireEvent.change(stepsArea, { target: { value: lines25 } });
    fireEvent.click(screen.getByTestId("goal-quick-create-submit"));

    await waitFor(() => expect(goalCreateBodies).toHaveLength(1));
    const submittedSteps = goalCreateBodies[0]?.checkpoints as Array<{
      title: string;
    }>;
    expect(submittedSteps).toHaveLength(24);
    expect(Array.from(submittedSteps[0]!.title).length).toBeLessThanOrEqual(
      180,
    );
    goalsView.unmount();
  });
});

function makeTestIdentity(accountId: string) {
  return {
    account: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: `User ${accountId}`,
      email: `${accountId}@example.test`,
      id: accountId,
      updated_at: "2026-12-01T00:00:00Z",
    },
    actors: [],
  };
}

describe("Personal Pulse v2 R3 closure regressions (4 P1 + 7 P2 + 1 P3 under StrictMode)", () => {
  it("R3 P1-1: synchronously captures auth ownership at submission and blocks same-tick and offline-resume cross-account deletes, captures, and delegations", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const runtime = createTestTeamHubRuntime();
      const tenantId = runtime.seed.tenant.id;
      let currentAccount = "acc-a";
      const deletedIdeas: string[] = [];
      const deletedGoals: string[] = [];
      const createdIdeas: string[] = [];
      const postedMessages: Array<{
        account: string;
        roomId: string;
        text: string;
      }> = [];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-pulse/ideas",
        (): PersonalIdeaListResponse => ({
          counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
          items: [
            makeIdea(tenantId, {
              id: `idea_${currentAccount}`,
              title: `Idea ${currentAccount}`,
            }),
          ],
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/personal-pulse/ideas",
        (req) => {
          const body = req.body as Record<string, unknown>;
          createdIdeas.push(
            `${currentAccount}:${typeof body.title === "string" ? body.title : ""}`,
          );
          return makeIdea(tenantId, { id: "idea_created" });
        },
      );
      runtime.server.on(
        "DELETE",
        "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
        (req) => {
          deletedIdeas.push(`${currentAccount}:${req.params.ideaId}`);
          return new Response(null, { status: 204 });
        },
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-pulse/goals",
        (): PersonalGoalListResponse => ({
          items: [
            makeGoal(tenantId, {
              contract_locked: false,
              id: `goal_${currentAccount}`,
              title: `Goal ${currentAccount}`,
            }),
          ],
          recommendations: [],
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
        "DELETE",
        "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
        (req) => {
          deletedGoals.push(`${currentAccount}:${req.params.goalId}`);
          return new Response(null, { status: 204 });
        },
      );
      runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
        agent: {
          display_name: "Another Me",
          id: `agt_${currentAccount}`,
        },
        room_id: `room_${currentAccount}`,
      }));
      runtime.server.on("POST", "/v0/rooms/{roomId}/messages", (req) => {
        const body = req.body as {
          segments?: Array<{ text?: string }>;
        };
        const roomId = req.params.roomId ?? "";
        postedMessages.push({
          account: currentAccount,
          roomId,
          text: body.segments?.[0]?.text ?? "",
        });
        return {
          created_at: "2026-12-28T00:00:00Z",
          id: "msg_1",
          room_id: roomId,
        };
      });

      // Case A: Offline pause as A -> switch to B -> resume online: 0 cross-account DELETE/POST
      const queryClient = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClient.setQueryData(
        teamHubSessionQueryKey,
        makeTestSession("sess-a", "acc-a"),
      );
      queryClient.setQueryData(
        teamHubIdentityQueryKey,
        makeTestIdentity("acc-a"),
      );

      const ideasView = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
                <Routes>
                  <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
                </Routes>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const ideaCardA = await screen.findByTestId("idea-card-idea_acc-a");
      fireEvent.click(
        within(ideaCardA).getByRole("button", { name: /Delete.*Idea acc-a/i }),
      );
      const ideaDialog = await screen.findByRole("dialog");
      const ideaConfirmBtn = within(ideaDialog).getByRole("button", {
        name: /^Delete$/i,
      });

      // Go offline while A is signed in, submit Delete + Capture -> queued/paused under A
      onlineManager.setOnline(false);
      fireEvent.click(ideaConfirmBtn);
      fireEvent.change(screen.getByTestId("ideas-capture-input"), {
        target: { value: "Private A Draft" },
      });
      fireEvent.click(screen.getByTestId("ideas-capture-submit"));

      // Switch to B while offline, then resume online
      currentAccount = "acc-b";
      act(() => {
        queryClient.setQueryData(
          teamHubSessionQueryKey,
          makeTestSession("sess-b", "acc-b"),
        );
        queryClient.setQueryData(
          teamHubIdentityQueryKey,
          makeTestIdentity("acc-b"),
        );
      });
      await act(async () => {
        onlineManager.setOnline(true);
        await queryClient.resumePausedMutations();
        await Promise.resolve();
      });

      expect(await screen.findByText("Idea acc-b")).toBeVisible();
      expect(deletedIdeas).toEqual([]);
      expect(createdIdeas).toEqual([]);
      ideasView.unmount();

      // Case B: Same-tick switch A -> B right after clicking Goal Delete & Goal Steering
      currentAccount = "acc-a";
      const qc2 = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      qc2.setQueryData(
        teamHubSessionQueryKey,
        makeTestSession("sess-a2", "acc-a"),
      );
      qc2.setQueryData(teamHubIdentityQueryKey, makeTestIdentity("acc-a"));

      const goalsView = render(
        <StrictMode>
          <QueryClientProvider client={qc2}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
                <Routes>
                  <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
                </Routes>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const inspectorA = await screen.findByTestId("goal-coach-inspector");
      const steerInput = within(inspectorA).getByPlaceholderText(
        /Tell your assistant how to adjust/i,
      );
      fireEvent.change(steerInput, {
        target: { value: "Private A steering note" },
      });
      fireEvent.click(
        within(inspectorA).getByRole("button", { name: /Delete goal/i }),
      );
      const goalDialog = await screen.findByRole("dialog");
      const goalConfirmBtn = within(goalDialog).getByRole("button", {
        name: /Delete/i,
      });
      const steerSubmitBtn = within(inspectorA).getByRole("button", {
        name: /Send to assistant/i,
      });

      // Same-tick: click Delete & Steer as A, immediately switch to B before microtasks run
      act(() => {
        goalConfirmBtn.click();
        steerSubmitBtn.click();
        currentAccount = "acc-b";
        qc2.setQueryData(
          teamHubSessionQueryKey,
          makeTestSession("sess-b2", "acc-b"),
        );
        qc2.setQueryData(teamHubIdentityQueryKey, makeTestIdentity("acc-b"));
      });

      expect(
        (await screen.findAllByRole("heading", { name: "Goal acc-b" })).length,
      ).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 30));
      expect(deletedGoals).toEqual([]);
      expect(postedMessages).toEqual([]);
      expect(unhandled).toEqual([]);
      goalsView.unmount();
    } finally {
      onlineManager.setOnline(true);
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("R3 P1-2: immediately invalidates Delete dialog and suspends writes when identity updates to B while session A remains cached", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let deleteCount = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [makeIdea(tenantId, { id: "idea_a_only", title: "Idea A" })],
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      () => {
        deleteCount += 1;
        return new Response(null, { status: 204 });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    queryClient.setQueryData(
      teamHubSessionQueryKey,
      makeTestSession("sess-a", "acc-a"),
    );

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const cardA = await screen.findByTestId("idea-card-idea_a_only");
    fireEvent.click(
      within(cardA).getByRole("button", { name: /Delete.*Idea A/i }),
    );
    const dialog = await screen.findByRole("dialog");
    const retainedConfirm = within(dialog).getByRole("button", {
      name: /^Delete$/i,
    });

    // Session A remains cached while identity updates first to account B -> mismatch!
    act(() => {
      queryClient.setQueryData(
        teamHubIdentityQueryKey,
        makeTestIdentity("acc-b"),
      );
      retainedConfirm.click();
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Idea A")).toBeNull();
    await new Promise((r) => setTimeout(r, 30));
    expect(deleteCount).toBe(0);
    view.unmount();
  });

  it("R3 P1-4: removes cross-day placeholder actionability during deferred day switch so Dec 28 standing-rule draft cannot submit onto Dec 27", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const feedbackPosts: Array<Record<string, unknown>> = [];
    let resolvePrevDay!: (edition: PersonalMomentsEdition) => void;
    let firstDaySeen = "";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      async (req) => {
        const day = req.query.get("day") ?? "";
        if (!firstDaySeen) firstDaySeen = day;
        if (day !== firstDaySeen) {
          return await new Promise<PersonalMomentsEdition>((resolve) => {
            resolvePrevDay = resolve;
          });
        }
        return makeEdition(tenantId, {
          generated_at: "2026-12-28T08:00:00Z",
          moments: [
            {
              category: "needs_you",
              is_new: true,
              key: "shared_key",
              kind: "meeting_digest",
              source_label: "Meetings",
              summary: "Dec 28 summary",
              timestamp: "2026-12-28T08:00:00Z",
              title: "Dec 28 Item",
              topic_signature: "sig-dec-28",
            },
          ],
          reference_day: "2026-12-28",
        });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (req) => {
        feedbackPosts.push(req.body as Record<string, unknown>);
        return {
          action: "stay_silent",
          moment_key: "shared_key",
          saved_to_pocket_note: false,
          updated_at: "2026-12-28T08:01:00Z",
        };
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(await screen.findByText("Dec 28 Item")).toBeVisible();

    // Navigate to previous day while its GET is deferred -> Dec 28 card MUST NOT remain actionable
    fireEvent.click(screen.getByRole("button", { name: /Previous day/i }));
    await waitFor(() => expect(resolvePrevDay).toBeDefined());
    expect(screen.queryByTestId("moment-card-shared_key")).toBeNull();

    // Resolve previous day with same key but different title & topic signature
    await act(async () => {
      resolvePrevDay(
        makeEdition(tenantId, {
          generated_at: "2026-12-27T08:00:00Z",
          moments: [
            {
              category: "needs_you",
              is_new: false,
              key: "shared_key",
              kind: "meeting_digest",
              source_label: "Meetings",
              summary: "Dec 27 summary",
              timestamp: "2026-12-27T08:00:00Z",
              title: "Dec 27 Item",
              topic_signature: "sig-dec-27",
            },
          ],
          reference_day: "2026-12-27",
        }),
      );
      await Promise.resolve();
    });

    expect(await screen.findByText("Dec 27 Item")).toBeVisible();
    expect(feedbackPosts).toEqual([]);
    view.unmount();
  });

  it("R3 P2-1: cold Ideas and Goals list GETs started during DELETE never resurrect deleted rows and stay absent on remount", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let ideaDeleted = false;
    let goalDeleted = false;
    let deferColdIdeaGet = false;
    let deferColdGoalGet = false;
    let resolveIdeaDelete!: () => void;
    const coldIdeaResolvers: Array<(res: PersonalIdeaListResponse) => void> =
      [];
    let resolveGoalDelete!: () => void;
    const coldGoalResolvers: Array<(res: PersonalGoalListResponse) => void> =
      [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      async () => {
        if (deferColdIdeaGet) {
          // Cold GET mounted during DELETE (deferred stale pre-delete snapshot)
          return await new Promise<PersonalIdeaListResponse>((resolve) => {
            coldIdeaResolvers.push(resolve);
          });
        }
        return {
          counts: {
            dismissed: 0,
            fresh: ideaDeleted ? 1 : 2,
            incubating: 0,
            promoted: 0,
          },
          items: ideaDeleted
            ? [makeIdea(tenantId, { id: "idea_keep", title: "Keep Idea" })]
            : [
                makeIdea(tenantId, { id: "idea_del", title: "Delete Me Idea" }),
                makeIdea(tenantId, { id: "idea_keep", title: "Keep Idea" }),
              ],
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      async () => {
        await new Promise<void>((resolve) => {
          resolveIdeaDelete = resolve;
        });
        ideaDeleted = true;
        return new Response(null, { status: 204 });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async () => {
        if (deferColdGoalGet) {
          return await new Promise<PersonalGoalListResponse>((resolve) => {
            coldGoalResolvers.push(resolve);
          });
        }
        return {
          items: goalDeleted
            ? [makeGoal(tenantId, { id: "goal_keep", title: "Keep Goal" })]
            : [
                makeGoal(tenantId, { id: "goal_del", title: "Delete Me Goal" }),
                makeGoal(tenantId, { id: "goal_keep", title: "Keep Goal" }),
              ],
          recommendations: [],
          summary: {
            achieved: 0,
            active: goalDeleted ? 1 : 2,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      async () => {
        await new Promise<void>((resolve) => {
          resolveGoalDelete = resolve;
        });
        goalDeleted = true;
        return new Response(null, { status: 204 });
      },
    );

    // 1. Ideas cold GET during DELETE
    const qcIdeas = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(qcIdeas, runtime);
    const ideasFirst = render(
      <StrictMode>
        <QueryClientProvider client={qcIdeas}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const delCard = await screen.findByTestId("idea-card-idea_del");
    fireEvent.click(
      within(delCard).getByRole("button", { name: /Delete.*Delete Me Idea/i }),
    );
    const dlg = await screen.findByRole("dialog");
    fireEvent.click(within(dlg).getByRole("button", { name: /^Delete$/i }));
    await waitFor(() => expect(resolveIdeaDelete).toBeDefined());

    // Remove cached ideas query and mount a cold list during in-flight DELETE
    qcIdeas.removeQueries({ queryKey: ["personal-pulse", "ideas"] });
    deferColdIdeaGet = true;
    const ideasCold = render(
      <StrictMode>
        <QueryClientProvider client={qcIdeas}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await waitFor(() => expect(coldIdeaResolvers.length).toBeGreaterThan(0));

    // Complete DELETE, then resolve the older cold GET containing the deleted row
    deferColdIdeaGet = false;
    await act(async () => {
      resolveIdeaDelete();
      await Promise.resolve();
    });
    await act(async () => {
      for (const resolve of coldIdeaResolvers) {
        resolve({
          counts: { dismissed: 0, fresh: 2, incubating: 0, promoted: 0 },
          items: [
            makeIdea(tenantId, { id: "idea_del", title: "Delete Me Idea" }),
            makeIdea(tenantId, { id: "idea_keep", title: "Keep Idea" }),
          ],
        });
      }
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByText("Delete Me Idea")).toBeNull();
    });
    ideasCold.unmount();
    ideasFirst.unmount();

    // Remount -> deleted idea MUST stay absent
    const ideasRemount = render(
      <StrictMode>
        <QueryClientProvider client={qcIdeas}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(await screen.findByText("Keep Idea")).toBeVisible();
    expect(screen.queryByText("Delete Me Idea")).toBeNull();
    ideasRemount.unmount();

    // 2. Goals cold GET during DELETE
    const qcGoals = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(qcGoals, runtime);
    const goalsFirst = render(
      <StrictMode>
        <QueryClientProvider client={qcGoals}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const insp = await screen.findByTestId("goal-coach-inspector");
    fireEvent.click(within(insp).getByRole("button", { name: /Delete goal/i }));
    const gDlg = await screen.findByRole("dialog");
    fireEvent.click(within(gDlg).getByRole("button", { name: /Delete/i }));
    await waitFor(() => expect(resolveGoalDelete).toBeDefined());

    qcGoals.removeQueries({ queryKey: ["personal-pulse", "goals"] });
    deferColdGoalGet = true;
    const goalsCold = render(
      <StrictMode>
        <QueryClientProvider client={qcGoals}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await waitFor(() => expect(coldGoalResolvers.length).toBeGreaterThan(0));

    deferColdGoalGet = false;
    await act(async () => {
      resolveGoalDelete();
      await Promise.resolve();
    });
    await act(async () => {
      for (const resolve of coldGoalResolvers) {
        resolve({
          items: [
            makeGoal(tenantId, { id: "goal_del", title: "Delete Me Goal" }),
            makeGoal(tenantId, { id: "goal_keep", title: "Keep Goal" }),
          ],
          recommendations: [],
          summary: {
            achieved: 0,
            active: 2,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        });
      }
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByText("Delete Me Goal")).toBeNull();
    });
    goalsCold.unmount();
    goalsFirst.unmount();

    const goalsRemount = render(
      <StrictMode>
        <QueryClientProvider client={qcGoals}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      (await screen.findAllByRole("heading", { name: "Keep Goal" })).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("Delete Me Goal")).toBeNull();
    goalsRemount.unmount();
  });

  it("R3 P2-2: failed quick-create or failed Pause never strands initial or filter Goals list loading in pending/idle", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveInitialGet!: (res: PersonalGoalListResponse) => void;
    let resolvePausedGet!: (res: PersonalGoalListResponse) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async (req) => {
        const status = req.query.get("status");
        if (status === "paused") {
          return await new Promise<PersonalGoalListResponse>((resolve) => {
            resolvePausedGet = resolve;
          });
        }
        return await new Promise<PersonalGoalListResponse>((resolve) => {
          resolveInitialGet = resolve;
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      () => teamHubErrorResponse(500, "INTERNAL", "create failed"),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      () => teamHubErrorResponse(500, "INTERNAL", "pause failed"),
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    await waitFor(() => expect(resolveInitialGet).toBeDefined());

    // Submit quick-create while initial GET is pending -> POST rejects -> initial GET MUST still complete
    fireEvent.change(screen.getByTestId("goal-quick-create-input"), {
      target: { value: "Failing New Goal" },
    });
    fireEvent.click(screen.getByTestId("goal-quick-create-submit"));
    expect(await screen.findByRole("alert")).toBeVisible();

    await act(async () => {
      resolveInitialGet({
        items: [
          makeGoal(tenantId, {
            contract_locked: false,
            id: "goal_existing",
            title: "Existing Active Goal",
          }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 1,
          verified_checkpoints: 0,
        },
      });
      await Promise.resolve();
    });
    expect(
      (
        await screen.findAllByRole("heading", {
          name: "Existing Active Goal",
        })
      ).length,
    ).toBeGreaterThan(0);

    // Switch to uncached Paused filter (deferred GET) and click Pause (rejects) -> Paused GET MUST NOT strand
    fireEvent.click(screen.getByRole("tab", { name: /^Paused$/i }));
    await waitFor(() => expect(resolvePausedGet).toBeDefined());
    const insp = screen.getByTestId("goal-coach-inspector");
    fireEvent.click(within(insp).getByRole("button", { name: /^Pause$/i }));
    await waitFor(() => expect(within(insp).getByRole("alert")).toBeVisible());

    await act(async () => {
      resolvePausedGet({
        items: [
          makeGoal(tenantId, {
            id: "goal_paused_1",
            status: "paused",
            title: "Paused Loaded Goal",
          }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 1,
          verified_checkpoints: 0,
        },
      });
      await Promise.resolve();
    });
    expect(
      (await screen.findAllByRole("heading", { name: "Paused Loaded Goal" }))
        .length,
    ).toBeGreaterThan(0);
    view.unmount();
  });

  it("R3 P2-3: late background curation GET never overwrites a successful curation PUT", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let deferBgGet = false;
    const bgGetResolvers: Array<(c: PersonalPulseCuration) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      async () => {
        if (deferBgGet) {
          return await new Promise<PersonalPulseCuration>((resolve) => {
            bgGetResolvers.push(resolve);
          });
        }
        return makeCuration({ focus_prompt: "Original" });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration({ focus_prompt: "Updated" }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime);
    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/moments`]}>
              <Routes>
                <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("Original")).toBeVisible();
    // Kick off a deferred background curation refetch
    deferBgGet = true;
    void queryClient.refetchQueries({
      queryKey: ["personal-pulse", "curation", tenantId],
    });
    await waitFor(() => expect(bgGetResolvers.length).toBeGreaterThan(0));
    deferBgGet = false;

    // Save changed focus successfully via PUT
    fireEvent.click(screen.getByTestId("pulse-curation-toggle"));
    fireEvent.change(screen.getByTestId("pulse-curation-focus-input"), {
      target: { value: "Updated" },
    });
    fireEvent.click(screen.getByTestId("pulse-curation-save"));
    expect(await screen.findByText("Updated")).toBeVisible();

    // Now resolve the older background GET with "Original"
    await act(async () => {
      for (const resolve of bgGetResolvers) {
        resolve(makeCuration({ focus_prompt: "Original" }));
      }
      await Promise.resolve();
    });

    expect(screen.getByText("Updated")).toBeVisible();
    fireEvent.click(screen.getByTestId("pulse-curation-toggle"));
    expect(screen.getByTestId("pulse-curation-focus-input")).toHaveValue(
      "Updated",
    );
    view.unmount();
  });

  it("R3 P2-4: earlier save success preserves newer typed drafts across all 5 editable forms (Goal brief, boundaries, new step, steering, curation focus)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveGoalPatch: ((goal: PersonalGoal) => void) | undefined;
    let resolveSteerMsg: ((res: unknown) => void) | undefined;
    let resolveCurationPut: ((c: PersonalPulseCuration) => void) | undefined;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [
          makeGoal(tenantId, {
            contract_locked: false,
            id: "goal_drafts",
            title: "Original Goal",
          }),
        ],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 2,
          verified_checkpoints: 1,
        },
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      async () =>
        await new Promise<PersonalGoal>((resolve) => {
          resolveGoalPatch = resolve;
        }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent: { display_name: "Another Me", id: "agt_1" },
      room_id: "room_1",
    }));
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      async () =>
        await new Promise((resolve) => {
          resolveSteerMsg = resolve;
        }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration({ focus_prompt: "Initial Focus" }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      async () =>
        await new Promise<PersonalPulseCuration>((resolve) => {
          resolveCurationPut = resolve;
        }),
    );

    // 1–4: GoalsPage forms
    const goalsView = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    const inspector = await screen.findByTestId("goal-coach-inspector");

    // (a) Goal brief
    fireEvent.click(
      within(inspector).getByRole("button", { name: /Edit brief/i }),
    );
    const briefTitleInput =
      within(inspector).getByDisplayValue("Original Goal");
    fireEvent.change(briefTitleInput, { target: { value: "Brief Save 1" } });
    fireEvent.click(within(inspector).getByRole("button", { name: /^Save$/i }));
    await waitFor(() => expect(resolveGoalPatch).toBeDefined());
    const finishBriefPatch = resolveGoalPatch!;
    resolveGoalPatch = undefined;
    fireEvent.change(briefTitleInput, { target: { value: "Brief Save 2" } });
    await act(async () => {
      finishBriefPatch(
        makeGoal(tenantId, {
          contract_locked: false,
          id: "goal_drafts",
          title: "Brief Save 1",
        }),
      );
      await Promise.resolve();
    });
    expect(briefTitleInput).toHaveValue("Brief Save 2");
    fireEvent.click(
      within(inspector).getByRole("button", { name: /^Cancel$/i }),
    );

    // (b) Goal boundaries
    fireEvent.click(screen.getByTestId("goal-advanced-constraints-toggle"));
    fireEvent.click(screen.getByTestId("goal-boundaries-edit-btn"));
    const writePolicyInput = within(
      screen.getByTestId("goal-advanced-constraints"),
    ).getByLabelText(/Write policy guardrail/i);
    fireEvent.change(writePolicyInput, { target: { value: "Policy 1" } });
    const boundariesSaveBtn = within(
      screen.getByTestId("goal-advanced-constraints"),
    ).getByRole("button", { name: /^Save$/i });
    await waitFor(() => expect(boundariesSaveBtn).not.toBeDisabled());
    fireEvent.click(boundariesSaveBtn);
    await waitFor(() => expect(resolveGoalPatch).toBeDefined());
    const finishBoundariesPatch = resolveGoalPatch!;
    resolveGoalPatch = undefined;
    fireEvent.change(writePolicyInput, { target: { value: "Policy 2" } });
    await act(async () => {
      finishBoundariesPatch(
        makeGoal(tenantId, { contract_locked: false, id: "goal_drafts" }),
      );
      await Promise.resolve();
    });
    expect(writePolicyInput).toHaveValue("Policy 2");

    // (c) Goal new step
    const stepInput = within(inspector).getByPlaceholderText(/Add a step/i);
    fireEvent.change(stepInput, { target: { value: "Step 1" } });
    const addStepBtn = within(inspector).getByRole("button", {
      name: /^Add$/i,
    });
    await waitFor(() => expect(addStepBtn).not.toBeDisabled());
    fireEvent.click(addStepBtn);
    await waitFor(() => expect(resolveGoalPatch).toBeDefined());
    const finishStepPatch = resolveGoalPatch!;
    resolveGoalPatch = undefined;
    fireEvent.change(stepInput, { target: { value: "Step 2" } });
    await act(async () => {
      finishStepPatch(
        makeGoal(tenantId, { contract_locked: false, id: "goal_drafts" }),
      );
      await Promise.resolve();
    });
    expect(stepInput).toHaveValue("Step 2");

    // (d) Goal steering input
    const steerInput = within(inspector).getByPlaceholderText(
      /Tell your assistant how to adjust/i,
    );
    fireEvent.change(steerInput, { target: { value: "Steer 1" } });
    fireEvent.click(
      within(inspector).getByRole("button", { name: /Send to assistant/i }),
    );
    await waitFor(() => expect(resolveSteerMsg).toBeDefined());
    const finishSteerMsg = resolveSteerMsg!;
    resolveSteerMsg = undefined;
    fireEvent.change(steerInput, { target: { value: "Steer 2" } });
    await act(async () => {
      finishSteerMsg({
        created_at: "2026-12-28T00:00:00Z",
        id: "msg_steer",
        room_id: "room_1",
      });
      await Promise.resolve();
    });
    expect(steerInput).toHaveValue("Steer 2");
    goalsView.unmount();

    // (e) Moments curation focus editor
    const momentsView = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(await screen.findByText("Initial Focus")).toBeVisible();
    fireEvent.click(screen.getByTestId("pulse-curation-toggle"));
    const focusInput = screen.getByTestId("pulse-curation-focus-input");
    fireEvent.change(focusInput, { target: { value: "Focus Save 1" } });
    fireEvent.click(screen.getByTestId("pulse-curation-save"));
    await waitFor(() => expect(resolveCurationPut).toBeDefined());
    const finishCurationPut = resolveCurationPut!;
    resolveCurationPut = undefined;
    fireEvent.change(focusInput, { target: { value: "Focus Save 2" } });
    await act(async () => {
      finishCurationPut(makeCuration({ focus_prompt: "Focus Save 1" }));
      await Promise.resolve();
    });
    expect(screen.getByTestId("pulse-curation-focus-input")).toHaveValue(
      "Focus Save 2",
    );
    momentsView.unmount();
  });

  it("R3 P2-5 & P2-6: preserves valid 137- and 160-code-point topic signatures intact and rejects path-traversal cross-tenant routes after canonicalization", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = "tenant-a";
    const sig137 = `topic:${"x".repeat(131)}`;
    const sig160Unicode = `${"\u4e2d".repeat(80)}${"\u{1f680}".repeat(80)}`;
    expect(countCodePoints(sig137)).toBe(137);
    expect(countCodePoints(sig160Unicode)).toBe(160);

    // P2-6 canonical traversal rejection matrix
    expect(
      resolveSafePulseRoutePath("/t/tenant-a/../tenant-b/goals", {
        currentTenantId: "tenant-a",
      }),
    ).toBeNull();
    expect(
      resolveSafePulseRoutePath("/t/tenant-a/%2e%2e/tenant-b/goals", {
        currentTenantId: "tenant-a",
      }),
    ).toBeNull();
    expect(
      resolveSafePulseRoutePath("/t/tenant-a//../tenant-b/goals", {
        currentTenantId: "tenant-a",
      }),
    ).toBeNull();
    expect(
      resolveSafePulseRoutePath("//evil.example/t/tenant-a/goals", {
        currentTenantId: "tenant-a",
      }),
    ).toBeNull();
    expect(
      resolveSafePulseRoutePath("/t/tenant-b/goals", {
        currentTenantId: "tenant-a",
      }),
    ).toBeNull();
    expect(
      resolveSafePulseRoutePath("/t/tenant-a/goals", {
        currentTenantId: "tenant-a",
      }),
    ).toBe("/t/tenant-a/goals");

    const feedbackBodies: Array<Record<string, unknown>> = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () =>
        makeEdition(tenantId, {
          moments: [
            {
              category: "needs_you",
              is_new: true,
              key: "m_sig_137",
              kind: "meeting_digest",
              recommended_action: {
                action_kind: "open",
                label: "Traversal Link",
                route_path: "/t/tenant-a/../tenant-b/goals",
              },
              route_path: "/t/tenant-a/../tenant-b/goals",
              source_label: "Meetings",
              summary: "Check signature preservation.",
              timestamp: "2026-12-28T08:00:00Z",
              title: "Signature 137 Card",
              topic_signature: sig137,
            },
            {
              category: "reflections",
              is_new: false,
              key: "m_sig_160",
              kind: "pocket_reflection",
              recommended_action: {
                action_kind: "open",
                label: "Safe Tenant A Link",
                route_path: "/t/tenant-a/goals",
              },
              source_label: "Pocket Notes",
              summary: "Unicode 160-code-point signature.",
              timestamp: "2026-12-28T07:00:00Z",
              title: "Signature 160 Card",
              topic_signature: sig160Unicode,
            },
          ],
        }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (req) => {
        feedbackBodies.push(req.body as Record<string, unknown>);
        return {
          action: "stay_silent",
          moment_key: String((req.body as Record<string, unknown>).moment_key),
          saved_to_pocket_note: false,
          updated_at: "2026-12-28T08:05:00Z",
        };
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    const card137 = await screen.findByTestId("moment-card-m_sig_137");
    const card160 = screen.getByTestId("moment-card-m_sig_160");

    // Traversal link MUST NOT render an active link; valid tenant-a link MUST render
    expect(
      within(card137).queryByRole("link", { name: /Traversal Link/i }),
    ).toBeNull();
    expect(
      within(card160).getByRole("link", { name: /Safe Tenant A Link/i }),
    ).toHaveAttribute("href", "/t/tenant-a/goals");

    // Both 137- and 160-code-point signatures round-trip without truncation
    fireEvent.click(within(card137).getByTestId("moment-less-like-this"));
    fireEvent.click(within(card160).getByTestId("moment-less-like-this"));
    await waitFor(() => expect(feedbackBodies).toHaveLength(2));
    expect(feedbackBodies[0]?.topic_signature).toBe(sig137);
    expect(feedbackBodies[1]?.topic_signature).toBe(sig160Unicode);
    view.unmount();
  });

  it("R3 P2-7: renders distinct curation error state with Retry button on initial GET failure and recovers cleanly on retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let shouldFail = true;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => {
        if (shouldFail) {
          return teamHubErrorResponse(500, "INTERNAL", "curation unavailable");
        }
        return makeCuration({ focus_prompt: "Recovered Focus" });
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    const bar = await screen.findByTestId("pulse-curation-bar");

    // Shows distinct error alert + Retry button, NOT permanent loading text
    expect(await within(bar).findByRole("alert")).toHaveTextContent(
      /Could not load your brief preferences/i,
    );
    expect(within(bar).queryByText(/Loading brief preferences/i)).toBeNull();
    const retryBtn = within(bar).getByTestId("pulse-curation-retry");
    expect(retryBtn).toHaveAttribute("data-voice-risk", "confirm");

    // Clicking Retry recovers and hydrates cleanly
    shouldFail = false;
    fireEvent.click(retryBtn);
    expect(await screen.findByText("Recovered Focus")).toBeVisible();
    expect(screen.getByTestId("pulse-curation-toggle")).not.toBeDisabled();
    view.unmount();
  });

  it("R3 P3-1: keeps fallback Goal tab counts coherent after marking an active goal achieved with zero-valued summaries", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let activeGoalAchieved = false;

    const zeroSummary = {
      achieved: 0,
      active: 0,
      locked_contracts: 0,
      total_checkpoints: 0,
      verified_checkpoints: 0,
    };

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (req): PersonalGoalListResponse => {
        const status = req.query.get("status") ?? "all";
        const allGoals = [
          makeGoal(tenantId, {
            contract_locked: false,
            id: "goal_a1",
            status: activeGoalAchieved ? "achieved" : "active",
            title: "Goal One",
          }),
          makeGoal(tenantId, {
            contract_locked: false,
            id: "goal_c1",
            status: "achieved",
            title: "Goal Two Done",
          }),
        ];
        const filtered =
          status === "all"
            ? allGoals
            : allGoals.filter((g) => g.status === status);
        return {
          items: filtered,
          recommendations: [],
          summary: zeroSummary,
        };
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      () => {
        activeGoalAchieved = true;
        return makeGoal(tenantId, {
          contract_locked: false,
          id: "goal_a1",
          status: "achieved",
          title: "Goal One",
        });
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    expect(
      (await screen.findAllByRole("heading", { name: "Goal One" })).length,
    ).toBeGreaterThan(0);

    // Load All (1 active + 1 completed) -> mark Goal One achieved
    fireEvent.click(screen.getByRole("tab", { name: /^All$/i }));
    await waitFor(() =>
      expect(
        screen.getByRole("tab", { name: /Completed \(1\)/i }),
      ).toBeVisible(),
    );
    fireEvent.click(
      within(screen.getByTestId("goal-coach-inspector")).getByRole("button", {
        name: /Mark achieved/i,
      }),
    );

    // Switch to In progress (active) and Paused -> BOTH must reflect Completed (2)
    await waitFor(() =>
      expect(
        screen.getByRole("tab", { name: /Completed \(2\)/i }),
      ).toBeVisible(),
    );
    fireEvent.click(screen.getByRole("tab", { name: /^In progress/i }));
    expect(
      await screen.findByRole("tab", { name: /Completed \(2\)/i }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: /^Paused$/i }));
    expect(
      await screen.findByRole("tab", { name: /Completed \(2\)/i }),
    ).toBeVisible();
    view.unmount();
  });
});

describe("Personal Pulse v2 R4 closure regressions (3 P1 + 6 P2 + 2 P3 under StrictMode)", () => {
  it("R4 P1-1: rejects offline deletion, capture, and delegation attempted before auth hydrates after a mounted clear (0 cross-account writes under Account B)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let currentAccount: "acc-a" | "acc-b" = "acc-a";
    const deletedIdeaCalls: Array<{ account: string; ideaId: string }> = [];
    const createdIdeaCalls: Array<{ account: string; title: string }> = [];
    const delegatedMessageCalls: Array<{
      account: string;
      roomId: string;
      text: string;
    }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [
          makeIdea(tenantId, {
            id: `idea_${currentAccount}`,
            run_prompt: `Private prompt for ${currentAccount}`,
            title: `Private Idea ${currentAccount}`,
          }),
        ],
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
      (req) => {
        deletedIdeaCalls.push({
          account: currentAccount,
          ideaId: req.params.ideaId ?? "",
        });
        return new Response(null, { status: 204 });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (req) => {
        const body = req.body as { title?: string };
        createdIdeaCalls.push({
          account: currentAccount,
          title: body.title ?? "",
        });
        return makeIdea(tenantId, {
          id: "idea_new",
          title: body.title ?? "",
        });
      },
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent: { display_name: "Another Me", id: `agt_${currentAccount}` },
      room_id: `room_${currentAccount}`,
    }));
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", (req) => {
      const body = req.body as { segments?: Array<{ text?: string }> };
      delegatedMessageCalls.push({
        account: currentAccount,
        roomId: req.params.roomId ?? "",
        text: body.segments?.[0]?.text ?? "",
      });
      return {
        created_at: "2026-12-28T00:00:00Z",
        id: "msg_1",
        room_id: req.params.roomId ?? "",
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime, "acc-a", "sess-a");

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("Private Idea acc-a")).toBeVisible();

    try {
      // Case A: Clear mounted QueryClient WITHOUT hydrating auth yet (unresolved principal)
      // Pre-auth reads and writes are both blocked until the next account hydrates.
      act(() => {
        queryClient.clear();
      });
      await waitFor(() => {
        expect(screen.queryByText("Private Idea acc-a")).toBeNull();
      });

      // Go offline and attempt capture with unresolved post-clear ownership -> rejected
      onlineManager.setOnline(false);
      const captureInputPostClear = screen.getByPlaceholderText(
        /Jot down a quick idea/i,
      );
      fireEvent.change(captureInputPostClear, {
        target: { value: "A post-clear private note" },
      });
      fireEvent.submit(captureInputPostClear.closest("form")!);

      // Hydrate Account B and resume online -> ZERO cross-account writes!
      currentAccount = "acc-b";
      act(() => {
        seedTestAuth(queryClient, runtime, "acc-b", "sess-b");
        onlineManager.setOnline(true);
      });
      await queryClient.resumePausedMutations();
      expect(await screen.findByText("Private Idea acc-b")).toBeVisible();
      expect(createdIdeaCalls).toEqual([]);

      // Case B: Un-hydrated cold QueryClient MUST NOT load private Ideas pre-auth
      // and MUST reject offline writes until principal resolves cleanly.
      view.unmount();
      currentAccount = "acc-a";
      const coldQc = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      const coldView = render(
        <StrictMode>
          <QueryClientProvider client={coldQc}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
                <Routes>
                  <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
                </Routes>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByText("Private Idea acc-a")).toBeNull();

      onlineManager.setOnline(false);
      const captureInput = screen.getByPlaceholderText(
        /Jot down a quick idea/i,
      );
      fireEvent.change(captureInput, { target: { value: "A private note" } });
      fireEvent.submit(captureInput.closest("form")!);

      // Now hydrate Account B and resume online -> ZERO cross-account writes!
      currentAccount = "acc-b";
      act(() => {
        seedTestAuth(coldQc, runtime, "acc-b", "sess-b");
        onlineManager.setOnline(true);
      });
      await coldQc.resumePausedMutations();
      expect(await screen.findByText("Private Idea acc-b")).toBeVisible();
      expect(screen.queryByText("Private Idea acc-a")).toBeNull();

      expect(deletedIdeaCalls).toEqual([]);
      expect(createdIdeaCalls).toEqual([]);
      expect(delegatedMessageCalls).toEqual([]);
      coldView.unmount();
    } finally {
      onlineManager.setOnline(true);
      view.unmount();
    }
  });

  it("R4 P1-2: rebinds passive observers to recreated Session/Identity queries across 300s, preserves mismatch guard until reconciliation, and cleans up on unmount", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let createPosts = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [makeIdea(tenantId, { id: "idea_1", title: "Pinned Idea" })],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      () => {
        createPosts += 1;
        return makeIdea(tenantId, { id: "idea_post", title: "Should Block" });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 300_000, retry: false },
      },
    });
    seedTestAuth(queryClient, runtime, "acc-a", "sess-a");

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("Pinned Idea")).toBeVisible();

    vi.useFakeTimers();
    try {
      // Remove and recreate BOTH auth queries with disagreeing accounts (session A, identity B)
      act(() => {
        queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
        queryClient.removeQueries({ queryKey: teamHubIdentityQueryKey });
        queryClient.setQueryData(teamHubSessionQueryKey, {
          account_id: "acc-a",
          created_at: "2026-12-27T00:00:00Z",
          expires_at: "2027-01-27T00:00:00Z",
          id: "sess-a",
        });
        queryClient.setQueryData(teamHubIdentityQueryKey, {
          account: {
            created_at: "2026-12-01T00:00:00Z",
            display_name: "Account B",
            email: "b@example.test",
            id: "acc-b",
            updated_at: "2026-12-01T00:00:00Z",
          },
          actors: [],
        });
      });

      const sessionQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      const identityQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubIdentityQueryKey });
      expect(sessionQuery?.getObserversCount()).toBe(1);
      expect(identityQuery?.getObserversCount()).toBe(1);

      // Advance past 300s GC window -> BOTH replacement queries remain pinned!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300_005);
      });
      expect(queryClient.getQueryData(teamHubSessionQueryKey)).toBeDefined();
      expect(queryClient.getQueryData(teamHubIdentityQueryKey)).toBeDefined();

      // Even if manually evicted, mismatch guard stays active and blocks writes
      act(() => {
        queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
        queryClient.removeQueries({ queryKey: teamHubIdentityQueryKey });
      });
      const captureInput = screen.getByPlaceholderText(
        /Jot down a quick idea/i,
      );
      fireEvent.change(captureInput, { target: { value: "Blocked write" } });
      fireEvent.submit(captureInput.closest("form")!);
      await act(async () => {
        await Promise.resolve();
      });
      expect(createPosts).toBe(0);

      // Unmount cleans up all passive observers
      view.unmount();
      const postUnmountSession = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(postUnmountSession?.getObserversCount() ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R4 P2-1: late Spawn Work Item response never resurrects a deleted Goal or restores its inspector", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let deleted = false;
    let resolveSpawn!: (res: {
      goal: PersonalGoal;
      work_item: { id: string; number: number; status: string; title: string };
    }) => void;

    const goal = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_spawn_del",
      title: "Goal To Delete After Spawn",
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: deleted ? [] : [goal],
        recommendations: [],
        summary: {
          achieved: 0,
          active: deleted ? 0 : 1,
          locked_contracts: 0,
          total_checkpoints: 1,
          verified_checkpoints: 0,
        },
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}/spawn-work-item",
      async () =>
        await new Promise((resolve) => {
          resolveSpawn = resolve;
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      () => {
        deleted = true;
        return new Response(null, { status: 204 });
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    const inspector = await screen.findByTestId("goal-coach-inspector");

    // 1. Trigger deferred Spawn Work Item
    fireEvent.click(
      within(inspector).getByRole("button", {
        name: /Let assistant move it forward/i,
      }),
    );
    await waitFor(() => expect(resolveSpawn).toBeDefined());

    // 2. Delete the Goal and let empty list refetch complete
    fireEvent.click(
      within(inspector).getByRole("button", { name: /Delete goal/i }),
    );
    const dlg = await screen.findByRole("dialog");
    fireEvent.click(within(dlg).getByRole("button", { name: /Delete Goal/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("goal-coach-inspector")).toBeNull();
    });

    // 3. Resolve older Spawn response -> deleted Goal MUST stay absent & inspector closed!
    await act(async () => {
      resolveSpawn({
        goal,
        work_item: {
          id: "wi_late",
          number: 99,
          status: "open",
          title: "Late work item",
        },
      });
      await Promise.resolve();
    });
    expect(screen.queryByTestId("goal-coach-inspector")).toBeNull();
    expect(screen.queryByText("Goal To Delete After Spawn")).toBeNull();
    view.unmount();
  });

  it("R4 P2-2: propagates own successful contract_revision into preserved newer Goal brief and boundaries drafts while still warning on external updates", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let currentRev = 1;
    const sentRevisions: Array<number | undefined> = [];
    let resolvePatch: ((goal: PersonalGoal) => void) | undefined;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => ({
        items: [
          makeGoal(tenantId, {
            contract_locked: false,
            contract_revision: currentRev,
            id: "goal_rev_prop",
            title: `Goal Rev ${currentRev}`,
          }),
        ],
        recommendations: [],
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
      async (req) => {
        const body = req.body as {
          boundaries?: { write_policy?: string };
          expected_contract_revision?: number;
          title?: string;
        };
        sentRevisions.push(body.expected_contract_revision);
        if (body.expected_contract_revision !== currentRev) {
          return teamHubErrorResponse(
            409,
            "GOAL_CONTRACT_REVISION_CONFLICT",
            "stale",
          );
        }
        return await new Promise<PersonalGoal>((resolve) => {
          resolvePatch = resolve;
        });
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    const inspector = await screen.findByTestId("goal-coach-inspector");

    // (a) Goal brief: save V1 (rev 1), type V2 while pending, resolve V1 -> rev 2
    fireEvent.click(
      within(inspector).getByRole("button", { name: /Edit brief/i }),
    );
    const titleInput = within(inspector).getByDisplayValue("Goal Rev 1");
    fireEvent.change(titleInput, { target: { value: "Brief V1" } });
    fireEvent.click(within(inspector).getByRole("button", { name: /^Save$/i }));
    await waitFor(() => expect(resolvePatch).toBeDefined());
    const finishBriefV1 = resolvePatch!;
    resolvePatch = undefined;
    fireEvent.change(titleInput, { target: { value: "Brief V2" } });

    currentRev = 2;
    await act(async () => {
      finishBriefV1(
        makeGoal(tenantId, {
          contract_locked: false,
          contract_revision: 2,
          id: "goal_rev_prop",
          title: "Brief V1",
        }),
      );
      await Promise.resolve();
    });

    // V2 retained, ZERO false external-update warning, next save sends rev 2 and succeeds!
    expect(titleInput).toHaveValue("Brief V2");
    expect(within(inspector).queryByText(/updated elsewhere/i)).toBeNull();
    const briefSave2 = within(inspector).getByRole("button", {
      name: /^Save$/i,
    });
    await waitFor(() => expect(briefSave2).not.toBeDisabled());
    fireEvent.click(briefSave2);
    await waitFor(() => expect(resolvePatch).toBeDefined());
    const finishBriefV2 = resolvePatch!;
    resolvePatch = undefined;
    currentRev = 3;
    await act(async () => {
      finishBriefV2(
        makeGoal(tenantId, {
          contract_locked: false,
          contract_revision: 3,
          id: "goal_rev_prop",
          title: "Brief V2",
        }),
      );
      await Promise.resolve();
    });
    expect(sentRevisions.slice(0, 2)).toEqual([1, 2]);

    // (b) Goal boundaries: save V1 (rev 3), type V2 while pending, resolve V1 -> rev 4
    fireEvent.click(screen.getByTestId("goal-advanced-constraints-toggle"));
    fireEvent.click(screen.getByTestId("goal-boundaries-edit-btn"));
    const policyInput = within(
      screen.getByTestId("goal-advanced-constraints"),
    ).getByLabelText(/Write policy guardrail/i);
    fireEvent.change(policyInput, { target: { value: "Policy V1" } });
    const bSave1 = within(
      screen.getByTestId("goal-advanced-constraints"),
    ).getByRole("button", { name: /^Save$/i });
    await waitFor(() => expect(bSave1).not.toBeDisabled());
    fireEvent.click(bSave1);
    await waitFor(() => expect(resolvePatch).toBeDefined());
    const finishBoundV1 = resolvePatch!;
    resolvePatch = undefined;
    fireEvent.change(policyInput, { target: { value: "Policy V2" } });

    currentRev = 4;
    await act(async () => {
      finishBoundV1(
        makeGoal(tenantId, {
          boundaries: { write_policy: "Policy V1" },
          contract_locked: false,
          contract_revision: 4,
          id: "goal_rev_prop",
          title: "Brief V2",
        }),
      );
      await Promise.resolve();
    });

    expect(policyInput).toHaveValue("Policy V2");
    expect(
      within(screen.getByTestId("goal-advanced-constraints")).queryByText(
        /updated elsewhere/i,
      ),
    ).toBeNull();
    const bSave2 = within(
      screen.getByTestId("goal-advanced-constraints"),
    ).getByRole("button", { name: /^Save$/i });
    await waitFor(() => expect(bSave2).not.toBeDisabled());
    fireEvent.click(bSave2);
    await waitFor(() => expect(resolvePatch).toBeDefined());
    const finishBoundV2 = resolvePatch!;
    resolvePatch = undefined;
    currentRev = 5;
    await act(async () => {
      finishBoundV2(
        makeGoal(tenantId, {
          boundaries: { write_policy: "Policy V2" },
          contract_locked: false,
          contract_revision: 5,
          id: "goal_rev_prop",
          title: "Brief V2",
        }),
      );
      await Promise.resolve();
    });
    expect(sentRevisions).toEqual([1, 2, 3, 4]);
    view.unmount();
  });

  it("R4 P2-3: failed background curation refetch preserves the open editable draft, shows an alert with Retry, and retries via Moments Refresh", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let shouldFailCuration = false;
    let curationGets = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => {
        curationGets += 1;
        if (shouldFailCuration) {
          return teamHubErrorResponse(500, "INTERNAL", "curation bg failed");
        }
        return makeCuration({ focus_prompt: "Hydrated Focus" });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime);

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/moments`]}>
              <Routes>
                <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("Hydrated Focus")).toBeVisible();
    fireEvent.click(screen.getByTestId("pulse-curation-toggle"));
    const focusInput = screen.getByTestId("pulse-curation-focus-input");
    fireEvent.change(focusInput, { target: { value: "Unsaved User Edit" } });

    // Trigger a failing background refetch (as happens during feedback revalidation)
    const getsBeforeFail = curationGets;
    shouldFailCuration = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "curation", tenantId],
      });
    });
    await waitFor(() => expect(curationGets).toBeGreaterThan(getsBeforeFail));

    // Editor stays open with unsaved user draft intact AND shows error alert + Retry
    expect(screen.getByTestId("pulse-curation-focus-input")).toHaveValue(
      "Unsaved User Edit",
    );
    const curationBar = screen.getByTestId("pulse-curation-bar");
    expect(await within(curationBar).findByRole("alert")).toBeVisible();
    expect(screen.getByTestId("pulse-curation-retry")).toBeVisible();

    // Moments Refresh ALSO retries failed background curation!
    const getsBeforeRefresh = curationGets;
    shouldFailCuration = false;
    fireEvent.click(screen.getByTestId("moments-refresh-btn"));
    await waitFor(() =>
      expect(curationGets).toBeGreaterThan(getsBeforeRefresh),
    );
    await waitFor(() =>
      expect(within(curationBar).queryByRole("alert")).toBeNull(),
    );
    expect(screen.getByTestId("pulse-curation-focus-input")).toHaveValue(
      "Unsaved User Edit",
    );
    view.unmount();
  });

  it("R4 P2-4: preserves opaque 160-code-point topic_signature including leading and trailing whitespace without trimming", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const opaque160 = ` ${"\u{1f525}".repeat(158)} `;
    expect(countCodePoints(opaque160)).toBe(160);
    const feedbackBodies: Array<Record<string, unknown>> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () =>
        makeEdition(tenantId, {
          moments: [
            {
              category: "needs_you",
              key: "moment:opaque_ws",
              kind: "work_running",
              source_label: "Meetings",
              summary: "Opaque signature card",
              timestamp: "2026-12-27T08:00:00Z",
              title: "Opaque WS Signature",
              topic_signature: opaque160,
            },
          ],
          overflow_moments: [],
        }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (req): PersonalMomentFeedbackResponse => {
        feedbackBodies.push(req.body as Record<string, unknown>);
        return {
          action: "stay_silent",
          moment_key: "moment:opaque_ws",
          recorded_clue: true,
          saved_to_pocket_note: false,
          updated_at: "2026-12-27T09:00:00Z",
        };
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(await screen.findByText("Opaque WS Signature")).toBeVisible();
    fireEvent.click(screen.getByTestId("moment-less-like-this"));
    await waitFor(() => expect(feedbackBodies).toHaveLength(1));
    expect(feedbackBodies[0]?.topic_signature).toBe(opaque160);
    expect(countCodePoints(String(feedbackBodies[0]?.topic_signature))).toBe(
      160,
    );
    view.unmount();
  });

  it("R4 P2-5: out-of-order curation PUT response across Moments remount never overwrites newer saved preferences", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let persistedFocus = "Initial";
    let resolveFirstPut!: (c: PersonalPulseCuration) => void;
    let putCount = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration({ focus_prompt: persistedFocus }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      async (req) => {
        putCount += 1;
        const body = req.body as { focus_prompt?: string };
        const nextFocus = body.focus_prompt ?? "";
        if (putCount === 1) {
          return await new Promise<PersonalPulseCuration>((resolve) => {
            resolveFirstPut = resolve;
          });
        }
        persistedFocus = nextFocus;
        return makeCuration({ focus_prompt: nextFocus });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime);

    const mountMoments = () =>
      render(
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

    // 1. Submit deferred PUT #1 ("First")
    const view1 = mountMoments();
    expect(await screen.findByText("Initial")).toBeVisible();
    fireEvent.click(screen.getByTestId("pulse-curation-toggle"));
    fireEvent.change(screen.getByTestId("pulse-curation-focus-input"), {
      target: { value: "First" },
    });
    fireEvent.click(screen.getByTestId("pulse-curation-save"));
    await waitFor(() => expect(resolveFirstPut).toBeDefined());
    view1.unmount();

    // 2. Remount Moments and save PUT #2 ("Second") immediately
    const view2 = mountMoments();
    expect(await screen.findByText("Initial")).toBeVisible();
    fireEvent.click(screen.getByTestId("pulse-curation-toggle"));
    fireEvent.change(screen.getByTestId("pulse-curation-focus-input"), {
      target: { value: "Second" },
    });
    fireEvent.click(screen.getByTestId("pulse-curation-save"));
    expect(await screen.findByText("Second")).toBeVisible();

    // 3. Resolve older PUT #1 -> cache and reopened editor MUST remain "Second"!
    await act(async () => {
      resolveFirstPut(makeCuration({ focus_prompt: "First" }));
      await Promise.resolve();
    });
    expect(screen.getByText("Second")).toBeVisible();
    fireEvent.click(screen.getByTestId("pulse-curation-toggle"));
    expect(screen.getByTestId("pulse-curation-focus-input")).toHaveValue(
      "Second",
    );
    view2.unmount();
  });

  it("R4 P2-6: Undo immediately closes and invalidates an open standing-rule draft so acknowledge+promote_to_rule can never be submitted", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const feedbackPayloads: Array<{
      action?: string;
      promote_to_rule?: boolean;
    }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (req): PersonalMomentFeedbackResponse => {
        const body = req.body as {
          action?: PersonalMomentFeedbackResponse["action"];
          promote_to_rule?: boolean;
        };
        feedbackPayloads.push(body);
        return {
          action: body.action ?? "acknowledge",
          moment_key: "moment:alex_reply",
          recorded_clue: true,
          saved_to_pocket_note: false,
          updated_at: "2026-12-27T09:00:00Z",
        };
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(
      await screen.findByText("Reply to Alex on migration window"),
    ).toBeVisible();

    // 1. Click Less like this -> open standing-rule draft -> edit rule text
    fireEvent.click(screen.getByTestId("moment-less-like-this"));
    const saveAsRuleBtn = await screen.findByRole("button", {
      name: /Keep as standing rule/i,
    });
    fireEvent.click(saveAsRuleBtn);
    const ruleInput = await screen.findByPlaceholderText(/Standing rule/i);
    fireEvent.change(ruleInput, { target: { value: "Quiet migration noise" } });

    // 2. Click Undo -> standing-rule draft MUST close immediately; no acknowledge+promote_to_rule!
    fireEvent.click(screen.getByRole("button", { name: /^Undo$/i }));
    await waitFor(() => {
      expect(screen.queryByPlaceholderText(/Standing rule/i)).toBeNull();
    });
    expect(screen.queryByRole("button", { name: /Save rule/i })).toBeNull();
    await waitFor(() => expect(feedbackPayloads).toHaveLength(2));
    expect(feedbackPayloads[1]).toMatchObject({
      action: "acknowledge",
      promote_to_rule: false,
    });
    view.unmount();
  });

  it("R4 P3-1: disables Mark read header button and handler during same-day placeholder loading", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let seenPosts = 0;
    let resolveNeedsYou!: (edition: PersonalMomentsEdition) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      async (req) => {
        if (req.query.get("category") === "needs_you") {
          return await new Promise<PersonalMomentsEdition>((resolve) => {
            resolveNeedsYou = resolve;
          });
        }
        return makeEdition(tenantId, { new_count: 2 });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/seen",
      () => {
        seenPosts += 1;
        return { last_seen_at: "2026-12-27T09:00:00Z" };
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    const markReadBtn = await screen.findByRole("button", {
      name: /Mark read/i,
    });
    expect(markReadBtn).not.toBeDisabled();

    // Switch to Needs you (deferred same-day placeholder load)
    fireEvent.click(screen.getByRole("tab", { name: /Needs you/i }));
    await waitFor(() => expect(resolveNeedsYou).toBeDefined());
    expect(markReadBtn).toBeDisabled();
    fireEvent.click(markReadBtn);
    expect(seenPosts).toBe(0);

    // Resolve with 0 new items -> button disappears, still 0 POSTs
    await act(async () => {
      resolveNeedsYou(makeEdition(tenantId, { new_count: 0 }));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Mark read/i })).toBeNull(),
    );
    expect(seenPosts).toBe(0);
    view.unmount();
  });

  it("R4 P3-2: updates positive cached Goal summaries coherently so marking the last active Goal achieved immediately updates counts when switching to Paused", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let achieved = false;
    let deferActiveRefetch = false;
    const activeRefetchResolvers: Array<
      (res: PersonalGoalListResponse) => void
    > = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async (req) => {
        const status = req.query.get("status") ?? "all";
        if (status === "active" && deferActiveRefetch) {
          return await new Promise<PersonalGoalListResponse>((resolve) => {
            activeRefetchResolvers.push(resolve);
          });
        }
        if (status === "paused") {
          return {
            items: [],
            recommendations: [],
            summary: {
              achieved: 0,
              active: 0,
              locked_contracts: 0,
              total_checkpoints: 0,
              verified_checkpoints: 0,
            },
          };
        }
        return {
          items: achieved
            ? []
            : [
                makeGoal(tenantId, {
                  contract_locked: false,
                  id: "goal_last_active",
                  status: "active",
                  title: "Last Active Goal",
                }),
              ],
          recommendations: [],
          summary: {
            achieved: achieved ? 1 : 0,
            active: achieved ? 0 : 1,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        };
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      () => {
        achieved = true;
        return makeGoal(tenantId, {
          contract_locked: false,
          id: "goal_last_active",
          status: "achieved",
          title: "Last Active Goal",
        });
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    expect(
      await screen.findByRole("tab", { name: /^In progress \(1\)$/i }),
    ).toBeVisible();

    // Defer the post-PATCH active refetch, mark achieved, then immediately switch to Paused
    deferActiveRefetch = true;
    fireEvent.click(
      within(screen.getByTestId("goal-coach-inspector")).getByRole("button", {
        name: /Mark achieved/i,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: /^In progress$/i })).toBeVisible(),
    );
    fireEvent.click(screen.getByRole("tab", { name: /^Paused$/i }));

    // Must NOT show stale "In progress (1)"; must show In progress (0) & Completed (1)
    await waitFor(() => {
      expect(
        screen.queryByRole("tab", { name: /^In progress \(1\)$/i }),
      ).toBeNull();
      expect(screen.getByRole("tab", { name: /^In progress$/i })).toBeVisible();
      expect(
        screen.getByRole("tab", { name: /^Completed \(1\)$/i }),
      ).toBeVisible();
    });

    // Cleanly settle any deferred refetch
    await act(async () => {
      for (const resolve of activeRefetchResolvers) {
        resolve({
          items: [],
          recommendations: [],
          summary: {
            achieved: 1,
            active: 0,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        });
      }
      await Promise.resolve();
    });
    view.unmount();
  });

  it("R5 P1-1: removing both auth queries while keeping the sentinel rejects pre-submit and mid-await writes without using historical lastKnownEffectiveAccountId", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let createCalls = 0;
    let messagePostCalls = 0;
    let resolveAnotherMe!: (res: { room_id: string }) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [
          makeIdea(tenantId, {
            id: "idea_a_live",
            run_prompt: "Private prompt A",
            title: "Live Idea A",
          }),
        ],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      () => {
        createCalls += 1;
        return makeIdea(tenantId, { id: "idea_created", title: "Created" });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/another-me",
      async () =>
        await new Promise<{ room_id: string }>((resolve) => {
          resolveAnotherMe = resolve;
        }),
    );
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", () => {
      messagePostCalls += 1;
      return { id: "msg_1" };
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime, "acc-a", "sess-a");

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const cardA = await screen.findByTestId("idea-card-idea_a_live");

    // 1. Start delegation while Session A + Identity A agree, then remove BOTH auth queries mid-await
    fireEvent.click(within(cardA).getByTestId("idea-delegate-btn"));
    await waitFor(() => expect(resolveAnotherMe).toBeDefined());

    act(() => {
      queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
      queryClient.removeQueries({ queryKey: teamHubIdentityQueryKey });
    });

    await act(async () => {
      resolveAnotherMe({ room_id: "room_acc_a" });
      await Promise.resolve();
    });
    expect(messagePostCalls).toBe(0);

    // 2. While BOTH auth queries remain absent (sentinel still intact), quick-create MUST NOT dispatch!
    const captureInput = screen.getByPlaceholderText(/Jot down a quick idea/i);
    fireEvent.change(captureInput, { target: { value: "Must not post" } });
    fireEvent.submit(captureInput.closest("form")!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(createCalls).toBe(0);
    view.unmount();
  });

  it("R5 P1-2: cold QueryClient unowned data is never actionable or retained once Account B hydrates within freshness window", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let currentAccount: "acc-a" | "acc-b" = "acc-a";
    let ideaGets = 0;
    const goalGetAccounts: string[] = [];
    const delegatedPayloads: Array<{ roomId: string; text: string }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => {
        ideaGets += 1;
        return {
          counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
          items: [
            makeIdea(tenantId, {
              id: `idea_${currentAccount}`,
              run_prompt: `Secret prompt ${currentAccount}`,
              title: `Private Idea ${currentAccount}`,
            }),
          ],
        };
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => {
        goalGetAccounts.push(currentAccount);
        return {
          items: [
            makeGoal(tenantId, {
              contract_locked: false,
              id: `goal_${currentAccount}`,
              title: `Private Goal ${currentAccount}`,
            }),
          ],
          recommendations: [],
          summary: {
            achieved: 0,
            active: 1,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        };
      },
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      room_id: `room_${currentAccount}`,
    }));
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", (req) => {
      const body = req.body as { text?: string } | undefined;
      delegatedPayloads.push({
        roomId: req.params.roomId ?? "",
        text: body?.text ?? "",
      });
      return { id: "msg_delegate" };
    });

    // 1. IdeasPage on cold QueryClient: 0 unowned GETs; hydrating B loads ONLY B's card
    const coldIdeasQc = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const ideasView = render(
      <StrictMode>
        <QueryClientProvider client={coldIdeasQc}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(ideaGets).toBe(0);
    expect(screen.queryByText("Private Idea acc-a")).toBeNull();

    currentAccount = "acc-b";
    act(() => {
      seedTestAuth(coldIdeasQc, runtime, "acc-b", "sess-b");
    });
    expect(await screen.findByText("Private Idea acc-b")).toBeVisible();
    expect(screen.queryByText("Private Idea acc-a")).toBeNull();
    expect(delegatedPayloads).toEqual([]);
    ideasView.unmount();

    // 2. GoalsPage on cold QueryClient: 0 unowned GETs, 0 private UI, Brief editor inaccessible until Account B hydrates
    currentAccount = "acc-a";
    const coldGoalsQc = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const goalsView = render(
      <StrictMode>
        <QueryClientProvider client={coldGoalsQc}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(goalGetAccounts).toEqual([]);
    expect(screen.queryByText("Private Goal acc-a")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit brief" })).toBeNull();

    currentAccount = "acc-b";
    act(() => {
      seedTestAuth(coldGoalsQc, runtime, "acc-b", "sess-b");
    });
    expect(
      (await screen.findAllByRole("heading", { name: "Private Goal acc-b" }))
        .length,
    ).toBeGreaterThan(0);
    expect(goalGetAccounts.length).toBeGreaterThan(0);
    expect(goalGetAccounts.every((acc) => acc === "acc-b")).toBe(true);
    expect(screen.queryByText("Private Goal acc-a")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit brief" }));
    expect(screen.getByDisplayValue("Private Goal acc-b")).toBeVisible();
    goalsView.unmount();
  });

  it("R5 P2-1: delayed GC removal of an obsolete auth query never detaches the replacement query passive observer across 300s and 600s", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [makeIdea(tenantId, { id: "idea_gc", title: "GC Safe Idea" })],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 300_000, retry: false },
      },
    });
    seedTestAuth(queryClient, runtime, "acc-a", "sess-a");

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("GC Safe Idea")).toBeVisible();

    vi.useFakeTimers();
    try {
      // Remove and recreate BOTH auth queries -> old instances have scheduled 300s GC timers
      act(() => {
        queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
        queryClient.removeQueries({ queryKey: teamHubIdentityQueryKey });
        seedTestAuth(queryClient, runtime, "acc-a", "sess-a-replacement");
      });

      const liveSessionQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      const liveIdentityQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubIdentityQueryKey });
      expect(liveSessionQuery?.getObserversCount()).toBe(1);
      expect(liveIdentityQuery?.getObserversCount()).toBe(1);

      // Advance >300s (fires obsolete query GC removal!) -> replacement observers MUST stay at 1!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300_005);
      });
      expect(liveSessionQuery?.getObserversCount()).toBe(1);
      expect(liveIdentityQuery?.getObserversCount()).toBe(1);

      // Advance >600s -> replacement queries STILL remain pinned in cache with 1 observer each!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300_005);
      });
      expect(queryClient.getQueryData(teamHubSessionQueryKey)).toBeDefined();
      expect(queryClient.getQueryData(teamHubIdentityQueryKey)).toBeDefined();
      expect(liveSessionQuery?.getObserversCount()).toBe(1);
      expect(liveIdentityQuery?.getObserversCount()).toBe(1);

      // Unmount transitions observers cleanly 1 -> 0 while both live queries remain present
      view.unmount();
      expect(liveSessionQuery?.getObserversCount()).toBe(0);
      expect(liveIdentityQuery?.getObserversCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R5 P2-2: unrelated Goal mutations never suppress Goal A Spawn Work Item receipt or cache upsert", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveSpawnA!: (res: {
      goal: PersonalGoal;
      work_item: { id: string; number: number; status: string; title: string };
    }) => void;

    const goalA = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_spawn_a",
      linked_work_items: [],
      title: "Goal A Spawner",
    });
    const goalC = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_other_c",
      status: "active",
      title: "Goal C Unrelated",
    });
    let liveGoals: PersonalGoal[] = [goalA, goalC];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (req): PersonalGoalListResponse => {
        const status = req.query.get("status") ?? "all";
        const filtered =
          status === "all"
            ? liveGoals
            : liveGoals.filter((item) => item.status === status);
        return {
          items: filtered,
          recommendations: [],
          summary: {
            achieved: liveGoals.filter((g) => g.status === "achieved").length,
            active: liveGoals.filter((g) => g.status === "active").length,
            locked_contracts: 0,
            total_checkpoints: liveGoals.length,
            verified_checkpoints: 0,
          },
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}/spawn-work-item",
      async () =>
        await new Promise((resolve) => {
          resolveSpawnA = resolve;
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (req) => {
        const body = req.body as { title?: string };
        const created = makeGoal(tenantId, {
          contract_locked: false,
          id: "goal_created_b",
          title: body?.title ?? "Goal B Quick",
        });
        liveGoals = [created, ...liveGoals];
        return created;
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    expect(
      (await screen.findAllByRole("heading", { name: "Goal A Spawner" }))
        .length,
    ).toBeGreaterThan(0);

    // Start deferred Spawn Work Item on Goal A
    fireEvent.click(
      within(screen.getByTestId("goal-coach-inspector")).getByRole("button", {
        name: /Let assistant move it forward/i,
      }),
    );
    await waitFor(() => expect(resolveSpawnA).toBeDefined());

    // Quick-create unrelated Goal B while Goal A's spawn is in flight!
    const quickInput = screen.getByPlaceholderText(
      "What goal do you want to focus on?",
    );
    fireEvent.change(quickInput, { target: { value: "Goal B Quick" } });
    fireEvent.submit(quickInput.closest("form")!);
    expect(
      (await screen.findAllByRole("heading", { name: "Goal B Quick" })).length,
    ).toBeGreaterThan(0);

    // Now resolve Goal A's successful spawn -> receipt banner + Work Item link MUST appear!
    const spawnedGoalA = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_spawn_a",
      linked_work_items: [
        {
          id: "wi_a_99",
          kind: "task",
          number: 99,
          priority: "medium",
          state: "open",
          title: "Spawned Task A",
          updated_at: "2026-12-27T09:00:00Z",
        },
      ],
      title: "Goal A Spawner",
    });
    liveGoals = liveGoals.map((g) =>
      g.id === "goal_spawn_a" ? spawnedGoalA : g,
    );
    await act(async () => {
      resolveSpawnA({
        goal: spawnedGoalA,
        work_item: {
          id: "wi_a_99",
          number: 99,
          status: "open",
          title: "Spawned Task A",
        },
      });
      await Promise.resolve();
    });

    expect(
      await screen.findByText(/Spawned and linked Work Item/i),
    ).toBeVisible();
    const link = screen.getByRole("link", { name: /^Work Item$/i });
    expect(link).toHaveAttribute("href", `/t/${tenantId}/dashboard/wi_a_99`);
    view.unmount();
  });

  it("R5 P2-3: disables the standing-rule input while submission V1 is in flight", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolvePromote!: (res: PersonalMomentFeedbackResponse) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      async (req) => {
        const body = req.body as {
          promote_to_rule?: boolean;
          rule_text?: string;
        };
        if (body.promote_to_rule) {
          return await new Promise<PersonalMomentFeedbackResponse>(
            (resolve) => {
              resolvePromote = resolve;
            },
          );
        }
        return {
          action: "stay_silent",
          moment_key: "moment:alex_reply",
          saved_to_pocket_note: false,
          updated_at: "2026-12-27T09:00:00Z",
        };
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(
      await screen.findByText("Reply to Alex on migration window"),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("moment-less-like-this"));
    const keepRuleBtn = await screen.findByRole("button", {
      name: /Keep as standing rule/i,
    });
    fireEvent.click(keepRuleBtn);

    const ruleInput = await screen.findByPlaceholderText(/Standing rule/i);
    fireEvent.change(ruleInput, { target: { value: "Rule V1" } });
    const saveRuleBtn = screen.getByRole("button", {
      name: /Save rule/i,
    });
    fireEvent.click(saveRuleBtn);

    await waitFor(() => expect(resolvePromote).toBeDefined());
    // While V1 submission is pending, input and Save button MUST be disabled!
    expect(ruleInput).toBeDisabled();
    expect(saveRuleBtn).toBeDisabled();

    await act(async () => {
      resolvePromote({
        action: "stay_silent",
        applied_rule_text: "Rule V1",
        moment_key: "moment:alex_reply",
        saved_to_pocket_note: false,
        updated_at: "2026-12-27T09:00:00Z",
      });
      await Promise.resolve();
    });
    expect(await screen.findByText(/Rule V1/i)).toBeVisible();
    view.unmount();
  });

  it("R5 P3-1: deleting a Completed Goal decrements the Completed summary bucket even when a stale Active cache precedes it in insertion order", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let deleted = false;
    const deferResolvers: Array<(res: PersonalGoalListResponse) => void> = [];
    let deferPostDelete = false;

    const goalInActive = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_moved",
      status: "active",
      title: "Moved Goal",
    });
    const goalOtherActive = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_stay_active",
      status: "active",
      title: "Still Active Goal",
    });
    const goalInCompleted = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_moved",
      status: "achieved",
      title: "Moved Goal",
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async (req) => {
        const status = req.query.get("status") ?? "all";
        if (deferPostDelete) {
          return await new Promise<PersonalGoalListResponse>((resolve) => {
            deferResolvers.push(resolve);
          });
        }
        if (status === "active") {
          // Stale Active cache (inserted FIRST) still has goal_moved as active!
          return {
            items: [goalInActive, goalOtherActive],
            recommendations: [],
            summary: {
              achieved: 0,
              active: 2,
              locked_contracts: 0,
              total_checkpoints: 2,
              verified_checkpoints: 0,
            },
          };
        }
        if (status === "achieved") {
          // Fresh Completed cache (inserted SECOND) has goal_moved as achieved!
          return {
            items: deleted ? [] : [goalInCompleted],
            recommendations: [],
            summary: {
              achieved: deleted ? 0 : 1,
              active: 1,
              locked_contracts: 0,
              total_checkpoints: 2,
              verified_checkpoints: 0,
            },
          };
        }
        return {
          items: [],
          recommendations: [],
          summary: {
            achieved: deleted ? 0 : 1,
            active: 1,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      () => {
        deleted = true;
        return new Response(null, { status: 204 });
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    // 1. Load stale Active cache FIRST
    expect(
      await screen.findByRole("tab", { name: /^In progress \(2\)$/i }),
    ).toBeVisible();

    // 2. Switch to Completed tab (fresher Completed cache inserted SECOND)
    fireEvent.click(screen.getByRole("tab", { name: /^Completed$/i }));
    expect(
      await screen.findByRole("tab", { name: /^Completed \(1\)$/i }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: /^In progress \(1\)$/i }),
    ).toBeVisible();

    // 3. Delete goal_moved from Completed while deferring post-delete GET refetches
    deferPostDelete = true;
    fireEvent.click(
      within(screen.getByTestId("goal-coach-inspector")).getByRole("button", {
        name: /Delete goal/i,
      }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Delete Goal/i }),
    );

    // Completed MUST decrement 1 -> 0, while In progress MUST STAY at 1 (NOT decremented to 0!)
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("tab", { name: /^Completed$/i })).toBeVisible();
      expect(
        screen.getByRole("tab", { name: /^In progress \(1\)$/i }),
      ).toBeVisible();
    });

    await act(async () => {
      for (const resolve of deferResolvers) {
        resolve({
          items: [],
          recommendations: [],
          summary: {
            achieved: 0,
            active: 1,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        });
      }
      await Promise.resolve();
    });
    view.unmount();
  });

  it("R5 P3-2: switching to an uncached Completed tab with placeholder data does not temporarily erase known positive tab counts", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveCompleted!: (res: PersonalGoalListResponse) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async (req) => {
        const status = req.query.get("status") ?? "all";
        if (status === "achieved") {
          return await new Promise<PersonalGoalListResponse>((resolve) => {
            resolveCompleted = resolve;
          });
        }
        return {
          items: [
            makeGoal(tenantId, {
              id: "goal_active_1",
              status: "active",
              title: "Active Goal One",
            }),
          ],
          recommendations: [],
          summary: {
            achieved: 2,
            active: 1,
            locked_contracts: 0,
            total_checkpoints: 3,
            verified_checkpoints: 2,
          },
        };
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    expect(
      await screen.findByRole("tab", { name: /^In progress \(1\)$/i }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: /^Completed \(2\)$/i }),
    ).toBeVisible();

    // Switch to uncached Completed tab while GET is pending (placeholder data from Active is displayed)
    fireEvent.click(screen.getByRole("tab", { name: /^Completed \(2\)$/i }));
    await waitFor(() => expect(resolveCompleted).toBeDefined());

    // Known positive counts MUST NOT flicker/erase to 0 while placeholder data is shown!
    expect(
      screen.getByRole("tab", { name: /^Completed \(2\)$/i }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: /^In progress \(1\)$/i }),
    ).toBeVisible();

    await act(async () => {
      resolveCompleted({
        items: [
          makeGoal(tenantId, {
            id: "goal_done_1",
            status: "achieved",
            title: "Done Goal One",
          }),
          makeGoal(tenantId, {
            id: "goal_done_2",
            status: "achieved",
            title: "Done Goal Two",
          }),
        ],
        recommendations: [],
        summary: {
          achieved: 2,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 3,
          verified_checkpoints: 2,
        },
      });
      await Promise.resolve();
    });
    expect(
      screen.getByRole("tab", { name: /^Completed \(2\)$/i }),
    ).toBeVisible();
    view.unmount();
  });
});
