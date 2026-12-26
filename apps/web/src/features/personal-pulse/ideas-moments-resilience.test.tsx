import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import {
  resetExperimentalFeaturesSessionFallback,
  setExperimentalFeatureEnabled,
} from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { IdeasPage } from "./ideas-page";
import { MomentsPage } from "./moments-page";
import type {
  PersonalMomentFeedbackResponse,
  PersonalMomentsEdition,
} from "./queries";

function renderRoute(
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
            <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
            <Route element={<MomentsPage />} path="/t/:tenantId/moments" />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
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
});
