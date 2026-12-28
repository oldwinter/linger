import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import {
  resetExperimentalFeaturesSessionFallback,
  setExperimentalFeatureEnabled,
} from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { GoalsPage } from "./goals-page";
import { IdeasPage } from "./ideas-page";
import { MomentsPage } from "./moments-page";
import { personalPulseMessages as m } from "./personal-pulse.messages";
import type {
  PersonalMomentFeedbackResponse,
  PersonalMomentsEdition,
} from "./queries";

function renderRoute(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialPath: string,
  options?: { strict?: boolean },
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  const tree = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
            <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
            <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  return render(options?.strict ? <StrictMode>{tree}</StrictMode> : tree);
}

afterEach(() => {
  cleanup();
  clearToasts();
  resetLanguageForTest();
  resetExperimentalFeaturesSessionFallback();
  window.localStorage.clear();
});

describe("Personal Pulse Ideas & Moments chaos resilience (#967)", () => {
  it("renders IdeasPage safely with Go null evidence/tags/counts/scanned_sources and handles starter capture errors", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      () => ({
        counts: null,
        items: [
          {
            confidence: 88,
            created_at: "2026-12-10T08:00:00Z",
            evidence: null,
            id: "idea_null_1",
            origin_kind: "wiki_collision",
            owner_actor_id: "act_human",
            status: "fresh",
            suggested_first_step: null,
            summary: null,
            tags: null,
            tenant_id: tenantId,
            title: "Null-safe Spark Card",
            updated_at: "2026-12-10T08:00:00Z",
            why_now: null,
          },
        ],
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/distill",
      () => ({
        created_count: 0,
        scanned_sources: null,
      }),
    );

    renderRoute(runtime, `/t/${tenantId}/ideas`);

    expect(await screen.findByText("Null-safe Spark Card")).toBeVisible();

    // Entering inline edit mode when tags/summary/why_now are null must not crash.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit idea: Null-safe Spark Card" }),
    );
    expect(screen.getByDisplayValue("Null-safe Spark Card")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Distill when scanned_sources is Go null must render status banner without crashing.
    fireEvent.click(
      screen.getByRole("button", { name: "Distill local signals" }),
    );
    expect(await screen.findByRole("status")).toBeVisible();
  });

  it("prevents horizontal overflow on IdeasPage cards with unspaced long URLs and keeps edit/delete controls shrink-safe", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const longToken =
      "https://example.invalid/super/long/unspaced/segment/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      () => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [
          {
            confidence: 91,
            created_at: "2026-12-10T08:00:00Z",
            evidence: [
              {
                date: "2026-12-10",
                kind: "wiki",
                label: longToken,
              },
            ],
            id: "idea_long_url",
            origin_kind: "manual",
            owner_actor_id: "act_human",
            status: "fresh",
            suggested_first_step: longToken,
            summary: longToken,
            tags: [longToken],
            tenant_id: tenantId,
            title: longToken,
            updated_at: "2026-12-10T08:00:00Z",
            why_now: longToken,
          },
        ],
      }),
    );

    const { container } = renderRoute(runtime, `/t/${tenantId}/ideas`);

    const heading = await screen.findByRole("heading", {
      level: 2,
      name: longToken,
    });
    expect(heading).toHaveClass("[overflow-wrap:anywhere]");

    const main = container.querySelector("main");
    expect(main).toHaveClass("overflow-x-hidden");

    const article = heading.closest("article");
    expect(article).toHaveClass("min-w-0", "overflow-hidden");

    const editButton = screen.getByRole("button", { name: /^Edit idea:/ });
    const deleteButton = screen.getByRole("button", { name: /^Delete idea:/ });
    expect(editButton.parentElement).toHaveClass("shrink-0");
    expect(deleteButton).toBeVisible();
  });

  it("handles starter spark capture 500 without unhandled rejection", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const unhandled: unknown[] = [];
    const onUnhandled = (event: PromiseRejectionEvent) => {
      unhandled.push(event.reason);
    };
    window.addEventListener("unhandledrejection", onUnhandled);

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      () => ({
        counts: { dismissed: 0, fresh: 0, incubating: 0, promoted: 0 },
        items: [],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      () => teamHubErrorResponse(500, "internal_error", "db unavailable"),
    );

    try {
      renderRoute(runtime, `/t/${tenantId}/ideas`);
      const addButtons = await screen.findAllByRole("button", {
        name: "Add to desk",
      });
      fireEvent.click(addButtons[0]!);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not save spark.",
      );
      expect(unhandled).toHaveLength(0);
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
    }
  });

  it("renders MomentsPage safely when Go returns null metrics, focus_priorities, moments, and dreaming_rules", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => ({
        dreaming_rules: null,
        edition_slot: "morning",
        focus_priorities: null,
        generated_at: "2026-12-10T08:00:00Z",
        headline: "",
        metrics: null,
        moments: null,
        reference_day: null,
        summary_narration: "",
      }),
    );

    const { container } = renderRoute(runtime, `/t/${tenantId}/moments`);

    expect(
      await screen.findByText(
        "Your private desk is quiet — capture a spark or lock your first Goal.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Quiet local edition")).toBeVisible();
    expect(screen.queryByText("Clear runway today")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Listen to edition" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Active goals")).not.toBeInTheDocument();
    expect(container.querySelector("main")).toHaveClass("overflow-x-hidden");
  });

  it("catches mark-read HTTP 500 without unhandled rejection, preserves unread state, and recovers on retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let seenAttempts = 0;
    let unreadCount = 2;
    const unhandled: unknown[] = [];
    const onUnhandled = (event: PromiseRejectionEvent) => {
      unhandled.push(event.reason);
    };
    window.addEventListener("unhandledrejection", onUnhandled);

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition => ({
        dreaming_rules: [],
        edition_slot: "morning",
        focus_priorities: [],
        generated_at: new Date().toISOString(),
        headline: "Updates",
        metrics: {
          active_goals: 1,
          active_proactive_rules: 0,
          completed_work_items: 1,
          fresh_ideas: 0,
          locked_contracts: 1,
          verified_checkpoints: 1,
        },
        moments: [
          {
            category: "agent_work",
            is_new: unreadCount > 0,
            key: "work_1",
            kind: "work_completed",
            source_label: "Work Items",
            summary:
              "https://example.invalid/very/long/unbroken/proof/summary/0123456789abcdef0123456789abcdef",
            timestamp: new Date().toISOString(),
            title: "Shipped resilience fix",
          },
        ],
        new_count: unreadCount,
        reference_day: "2026-12-10",
        summary_narration: "Morning edition.",
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/seen",
      () => {
        seenAttempts += 1;
        if (seenAttempts === 1) {
          return teamHubErrorResponse(500, "internal_error", "write failed");
        }
        unreadCount = 0;
        return { last_seen_at: new Date().toISOString() };
      },
    );

    try {
      renderRoute(runtime, `/t/${tenantId}/moments`);

      const markReadBtn = await screen.findByRole("button", {
        name: "Mark read",
      });
      fireEvent.click(markReadBtn);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not save feedback.");
      expect(unhandled).toHaveLength(0);
      // Unread count is preserved so the user can retry.
      expect(screen.getByText("2 new")).toBeVisible();
      expect(screen.getByRole("button", { name: "Mark read" })).toBeVisible();

      // Clicking Retry recovers cleanly and clears the error alert.
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => {
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(
          screen.queryByRole("button", { name: "Mark read" }),
        ).not.toBeInTheDocument();
      });
      expect(seenAttempts).toBe(2);
      expect(unhandled).toHaveLength(0);
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
    }
  });

  it("localizes Moments rule-promotion prefill in zh-CN without hardcoded English", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition => ({
        dreaming_rules: [],
        edition_slot: "morning",
        focus_priorities: [],
        generated_at: new Date().toISOString(),
        headline: "Updates",
        metrics: {
          active_goals: 1,
          active_proactive_rules: 0,
          completed_work_items: 1,
          fresh_ideas: 0,
          locked_contracts: 1,
          verified_checkpoints: 1,
        },
        moments: [
          {
            category: "agent_work",
            key: "work_zh_1",
            kind: "work_completed",
            source_label: "Work Items",
            summary: "Completed local nightly verification run",
            timestamp: new Date().toISOString(),
            title: "Nightly verification finished",
          },
        ],
        reference_day: "2026-12-10",
        summary_narration: "Morning edition.",
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (request): PersonalMomentFeedbackResponse => {
        const body = request.body as {
          action?: "tell_sooner" | "stay_silent" | "follow_up_later";
          moment_key?: string;
        };
        return {
          action: body.action ?? "tell_sooner",
          moment_key: body.moment_key ?? "work_zh_1",
          recorded_clue: true,
          saved_to_pocket_note: false,
          updated_at: new Date().toISOString(),
        };
      },
    );

    renderRoute(runtime, `/t/${tenantId}/moments`);

    fireEvent.click(
      await screen.findByRole("button", {
        name: zhCN.personalPulse.dreamingSidebarTitle,
      }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: zhCN.personalPulse.feedbackTellSooner,
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: zhCN.personalPulse.feedbackPromoteRule,
      }),
    );

    const ruleInput = screen.getByPlaceholderText(
      zhCN.personalPulse.feedbackPromoteRulePlaceholder,
    );
    expect(ruleInput).toHaveValue(
      `${zhCN.personalPulse.sourceWorkItems} → ${zhCN.personalPulse.feedbackTellSooner}`,
    );
    expect((ruleInput as HTMLInputElement).value).not.toContain("Work Items");
    expect((ruleInput as HTMLInputElement).value).not.toContain("Tell now");
  });

  it("hides /library/life-alchemy Moment links when life-alchemy Lab is off and localizes observed-days proof in zh-CN (#1201)", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      (): PersonalMomentsEdition => ({
        dreaming_rules: [],
        edition_slot: "morning",
        focus_priorities: [],
        generated_at: new Date().toISOString(),
        headline: "Updates",
        metrics: {
          active_goals: 1,
          active_proactive_rules: 0,
          completed_work_items: 0,
          fresh_ideas: 0,
          locked_contracts: 1,
          verified_checkpoints: 0,
        },
        moments: [
          {
            category: "reflections",
            key: "undercurrent:lue_1",
            kind: "undercurrent",
            proof: {
              label: "14/14 days observed",
              status: "surfaced",
            },
            route_path: `/t/${tenantId}/library/life-alchemy`,
            source_label: "Life Alchemy",
            summary: "Tuesdays pair well with a quiet morning focus block.",
            timestamp: new Date().toISOString(),
            title: "Tuesdays carry the densest trace",
          },
          {
            category: "goal_proof",
            key: "goal_1",
            kind: "goal_checkpoint",
            route_path: `/t/${tenantId}/goals?goal=goal_1`,
            source_label: "Goals",
            summary: "Completed weekly verification.",
            timestamp: new Date().toISOString(),
            title: "Weekly goal progress",
          },
        ],
        reference_day: "2026-12-10",
        summary_narration: "Morning edition.",
      }),
    );

    const expectedObservedLabel = zhCN.personalPulse.proofDaysObserved
      .replace("{observed}", "14")
      .replace("{required}", "14");

    // Default state: life-alchemy Lab is OFF -> /library/life-alchemy link must stay hidden.
    renderRoute(runtime, `/t/${tenantId}/moments`);

    expect(
      await screen.findByText("Tuesdays carry the densest trace"),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.personalPulse.sourceLifeAlchemy),
    ).toBeVisible();
    expect(screen.getByText(expectedObservedLabel)).toBeVisible();
    expect(screen.queryByText(/days observed/i)).not.toBeInTheDocument();

    const linksWhileOff = screen.getAllByRole("link");
    expect(
      linksWhileOff.some((link) =>
        link.getAttribute("href")?.includes("/library/life-alchemy"),
      ),
    ).toBe(false);
    expect(
      linksWhileOff.some(
        (link) =>
          link.getAttribute("href") === `/t/${tenantId}/goals?goal=goal_1`,
      ),
    ).toBe(true);

    // Turning life-alchemy Lab ON reveals the /library/life-alchemy Moment link.
    cleanup();
    setExperimentalFeatureEnabled(undefined, "life-alchemy", true);
    renderRoute(runtime, `/t/${tenantId}/moments`);

    expect(
      await screen.findByText("Tuesdays carry the densest trace"),
    ).toBeVisible();
    const linksWhileOn = screen.getAllByRole("link");
    expect(
      linksWhileOn.some(
        (link) =>
          link.getAttribute("href") === `/t/${tenantId}/library/life-alchemy`,
      ),
    ).toBe(true);
  });

  it("filters null entries in IdeasPage items and enforces single-POST sync useRef locks on Quick Spark and Distill with clean error retry (#2753)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    let createCalls = 0;
    let distillCalls = 0;
    let resolveCreate!: (res: unknown) => void;
    let resolveDistill!: (res: unknown) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      () => ({
        counts: null,
        items: [
          null,
          {
            confidence: 86,
            created_at: "2026-12-27T08:00:00Z",
            evidence: [
              null,
              { date: "2026-12-27", kind: "wiki", label: "Doc" },
            ],
            id: "idea_valid_2753",
            origin_kind: "manual",
            owner_actor_id: "act_human",
            status: "fresh",
            suggested_first_step: "Draft checklist",
            summary: "Valid spark surviving null sibling",
            tags: ["ops"],
            tenant_id: tenantId,
            title: "Resilient Spark 2753",
            updated_at: "2026-12-27T08:00:00Z",
            why_now: "Needs attention",
          },
        ],
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      async () => {
        createCalls += 1;
        if (createCalls === 1) {
          return await new Promise((resolve) => {
            resolveCreate = resolve;
          });
        }
        return {
          confidence: 80,
          created_at: "2026-12-27T09:00:00Z",
          evidence: [],
          id: `idea_created_${createCalls}`,
          origin_kind: "manual",
          owner_actor_id: "act_human",
          status: "fresh",
          tags: [],
          tenant_id: tenantId,
          title: "New Spark Retry",
          updated_at: "2026-12-27T09:00:00Z",
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/distill",
      async () => {
        distillCalls += 1;
        if (distillCalls === 1) {
          return await new Promise((resolve) => {
            resolveDistill = resolve;
          });
        }
        return {
          created_count: 1,
          scanned_sources: ["work_items"],
          updated_count: 0,
        };
      },
    );

    renderRoute(runtime, `/t/${tenantId}/ideas`, { strict: true });

    // Null element in items array must not crash and valid item renders with accurate Fresh (1) tab count.
    expect(await screen.findByText("Resilient Spark 2753")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Fresh (1)" })).toBeVisible();

    // Quick Spark synchronous double-click in same tick -> strictly 1 POST.
    const captureInput = screen.getByPlaceholderText(
      translate(m.capturePlaceholder),
    );
    fireEvent.change(captureInput, { target: { value: "New Spark Retry" } });
    const captureSubmit = screen.getByRole("button", {
      name: translate(m.captureSubmit),
    });
    act(() => {
      captureSubmit.click();
      captureSubmit.click();
    });
    await waitFor(() => expect(createCalls).toBe(1));

    // Failure releases ref lock cleanly so user can retry.
    await act(async () => {
      resolveCreate(teamHubErrorResponse(500, "internal_error", "boom"));
      await Promise.resolve();
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(m.captureFailed),
    );
    fireEvent.click(captureSubmit);
    await waitFor(() => expect(createCalls).toBe(2));

    // Distill synchronous double-click in same tick -> strictly 1 POST.
    const distillBtn = screen.getByRole("button", {
      name: translate(m.distillButton),
    });
    act(() => {
      distillBtn.click();
      distillBtn.click();
    });
    await waitFor(() => expect(distillCalls).toBe(1));

    // Failure releases ref lock cleanly so user can retry distill.
    await act(async () => {
      resolveDistill(teamHubErrorResponse(500, "internal_error", "boom"));
      await Promise.resolve();
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(m.distillFailed),
    );
    fireEvent.click(distillBtn);
    await waitFor(() => expect(distillCalls).toBe(2));
  });

  it("enforces single-POST sync useRef lock on GoalsPage CreateGoalModal submit and releases on failure for retry (#2753)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    let goalPostCalls = 0;
    let resolveGoalPost!: (res: unknown) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      () => ({
        items: [],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 0,
          locked_contracts: 0,
          total_checkpoints: 0,
          verified_checkpoints: 0,
        },
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async () => {
        goalPostCalls += 1;
        if (goalPostCalls === 1) {
          return await new Promise((resolve) => {
            resolveGoalPost = resolve;
          });
        }
        return {
          boundaries: {
            quiet_hours: "22:00-08:00",
            write_policy: "Ask before external writes",
          },
          cadence: "weekly",
          checkpoints: [],
          contract_locked: true,
          contract_revision: 1,
          created_at: "2026-12-27T09:00:00Z",
          health: "on_track",
          id: "goal_created_2753",
          linked_work_item_ids: [],
          outcome: "Outcome",
          owner_actor_id: "act_human",
          progress_percent: 0,
          status: "active",
          tenant_id: tenantId,
          title: "Lock Single Goal Submit",
          updated_at: "2026-12-27T09:00:00Z",
        };
      },
    );

    renderRoute(runtime, `/t/${tenantId}/goals`, { strict: true });

    const newGoalButton = await screen.findByRole("button", {
      name: translate(m.newGoalButton),
    });
    fireEvent.click(newGoalButton);

    const dialog = await screen.findByRole("dialog");
    const titleInput = dialog.querySelector('input[type="text"]')!;
    fireEvent.change(titleInput, {
      target: { value: "Lock Single Goal Submit" },
    });

    const submitButton = screen.getByRole("button", {
      name: translate(m.createGoalSubmit),
    });
    act(() => {
      submitButton.click();
      submitButton.click();
    });
    await waitFor(() => expect(goalPostCalls).toBe(1));

    // Reject first POST and verify ref lock releases so retry succeeds with 2nd POST.
    await act(async () => {
      resolveGoalPost(teamHubErrorResponse(500, "internal_error", "boom"));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: translate(m.createGoalSubmit) }),
      ).not.toBeDisabled(),
    );

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.createGoalSubmit) }),
    );
    await waitFor(() => expect(goalPostCalls).toBe(2));
  });

  it("enforces synchronous useRef locks on MomentsPage Refresh, Mark read, and per-moment Feedback under StrictMode and releases after settlement", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    let refreshGets = 0;
    let seenPosts = 0;
    const feedbackPostsByKey = new Map<string, number>();

    let resolveRefresh!: (res: unknown) => void;
    let resolveSeen!: (res: unknown) => void;
    const resolveFeedbackByKey = new Map<string, (res: unknown) => void>();

    const buildEdition = (newCount: number): PersonalMomentsEdition => ({
      dreaming_rules: [],
      edition_slot: "morning",
      focus_priorities: [],
      generated_at: new Date().toISOString(),
      headline: "Morning edition",
      metrics: {
        active_goals: 1,
        active_proactive_rules: 0,
        completed_work_items: 2,
        fresh_ideas: 0,
        locked_contracts: 1,
        verified_checkpoints: 1,
      },
      moments: [
        {
          category: "agent_work",
          is_new: newCount > 0,
          key: "moment_alpha",
          kind: "work_completed",
          source_label: "Work Items",
          summary: "First verified deliverable",
          timestamp: new Date().toISOString(),
          title: "Alpha Milestone",
        },
        {
          category: "agent_work",
          is_new: false,
          key: "moment_beta",
          kind: "work_completed",
          source_label: "Work Items",
          summary: "Second verified deliverable",
          timestamp: new Date().toISOString(),
          title: "Beta Milestone",
        },
      ],
      new_count: newCount,
      reference_day: "2026-12-27",
      summary_narration: "Two deliverables ready.",
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      async (request) => {
        if (request.query.get("refresh") === "true") {
          refreshGets += 1;
          if (refreshGets === 1) {
            return await new Promise((resolve) => {
              resolveRefresh = resolve;
            });
          }
          return buildEdition(1);
        }
        return buildEdition(1);
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/seen",
      async () => {
        seenPosts += 1;
        if (seenPosts === 1) {
          return await new Promise((resolve) => {
            resolveSeen = resolve;
          });
        }
        return { last_seen_at: new Date().toISOString() };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      async (request) => {
        const key = String(
          (request.body as { readonly moment_key?: string } | undefined)
            ?.moment_key ?? "",
        );
        const nextCount = (feedbackPostsByKey.get(key) ?? 0) + 1;
        feedbackPostsByKey.set(key, nextCount);
        if (nextCount === 1) {
          return await new Promise((resolve) => {
            resolveFeedbackByKey.set(key, resolve);
          });
        }
        return {
          action: "acknowledge",
          moment_key: key,
          recorded_clue: false,
          saved_to_pocket_note: false,
          updated_at: new Date().toISOString(),
        } satisfies PersonalMomentFeedbackResponse;
      },
    );

    renderRoute(runtime, `/t/${tenantId}/moments`, { strict: true });

    expect(await screen.findByText("Alpha Milestone")).toBeVisible();
    expect(screen.getByText("Beta Milestone")).toBeVisible();

    // 1. Refresh synchronous double-click -> strictly 1 GET ?refresh=true; failure releases lock.
    const refreshButton = screen.getByRole("button", {
      name: translate(m.refresh),
    });
    act(() => {
      refreshButton.click();
      refreshButton.click();
    });
    await waitFor(() => expect(refreshGets).toBe(1));

    await act(async () => {
      resolveRefresh(teamHubErrorResponse(500, "internal_error", "boom"));
      await Promise.resolve();
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(m.momentsRefreshFailed),
    );
    fireEvent.click(refreshButton);
    await waitFor(() => expect(refreshGets).toBe(2));

    // 2. Mark read synchronous double-click -> strictly 1 POST /seen; failure releases lock.
    const markReadButton = screen.getByRole("button", {
      name: translate(m.markEditionRead),
    });
    act(() => {
      markReadButton.click();
      markReadButton.click();
    });
    await waitFor(() => expect(seenPosts).toBe(1));

    await act(async () => {
      resolveSeen(teamHubErrorResponse(500, "internal_error", "boom"));
      await Promise.resolve();
    });
    await waitFor(() => expect(markReadButton).not.toBeDisabled());
    fireEvent.click(markReadButton);
    await waitFor(() => expect(seenPosts).toBe(2));

    // 3. Feedback synchronous double-click on same moment -> strictly 1 POST;
    //    different moment remains independently clickable; settlement releases lock.
    const doneButtons = screen.getAllByRole("button", {
      name: translate(m.feedbackAcknowledge),
    });
    expect(doneButtons).toHaveLength(2);
    const alphaDone = doneButtons[0]!;
    const betaDone = doneButtons[1]!;

    act(() => {
      alphaDone.click();
      alphaDone.click();
      betaDone.click();
      betaDone.click();
    });
    await waitFor(() => {
      expect(feedbackPostsByKey.get("moment_alpha")).toBe(1);
      expect(feedbackPostsByKey.get("moment_beta")).toBe(1);
    });

    await act(async () => {
      resolveFeedbackByKey.get("moment_alpha")?.({
        moment_key: "moment_alpha",
      });
      resolveFeedbackByKey.get("moment_beta")?.(
        teamHubErrorResponse(500, "internal_error", "boom"),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(alphaDone).not.toBeDisabled();
      expect(betaDone).not.toBeDisabled();
    });

    fireEvent.click(alphaDone);
    fireEvent.click(betaDone);
    await waitFor(() => {
      expect(feedbackPostsByKey.get("moment_alpha")).toBe(2);
      expect(feedbackPostsByKey.get("moment_beta")).toBe(2);
    });
  });
});
