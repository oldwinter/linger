import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  formatLocale,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentLookAroundSection } from "./agent-look-around-section";

afterEach(() => {
  resetLanguageForTest();
});

function renderSection(
  runtime = createTestTeamHubRuntime(),
  options: { canEdit?: boolean } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    runtime,
    ...render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AgentLookAroundSection
              agentId="actor-agent-codex"
              canEdit={options.canEdit}
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    ),
  };
}

describe("AgentLookAroundSection", () => {
  it("loads config, toggles Look Around, saves schedule scope, and triggers manual sweep", async () => {
    const runtime = createTestTeamHubRuntime();
    renderSection(runtime);

    expect(await screen.findByText("Hard read-only")).toBeVisible();
    const toggle = await screen.findByRole("switch", {
      name: "Enable Look Around sweeps",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Enable Look Around sweeps" }),
      ).toHaveAttribute("aria-checked", "true"),
    );

    fireEvent.change(screen.getByLabelText("Watched repositories"), {
      target: { value: "oldwinter/linger, org/docs" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    expect(await screen.findByText("Schedule saved.")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Run sweep now" }));
    expect(await screen.findByText("Read-only sweep started.")).toBeVisible();
  });

  it("displays auto-disabled alert after consecutive failures", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      () => ({
        agent_actor_id: "actor-agent-codex",
        enabled: false,
        cadence_preset: "weekdays_4h",
        interval_hours: 4,
        weekdays_only: true,
        active_hours_start: 8,
        active_hours_end: 20,
        timezone: "UTC",
        max_duration_sec: 600,
        max_active_suggestions: 5,
        featured_suggestions_limit: 3,
        consecutive_failures: 10,
        auto_disabled_reason:
          "auto-disabled after 10 consecutive sweep failures",
        scope_repos: [],
        scope_channels: [],
        policy_mode: "read_only_sweep",
        last_status: "auto_disabled",
      }),
    );

    renderSection(runtime);

    expect(
      await screen.findByText(
        "Automatically disabled after repeated sweep failures.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("auto-disabled after 10 consecutive sweep failures"),
    ).toBeVisible();
  });

  it("promotes, snoozes, and dismisses suggestions from the Suggestions Queue", async () => {
    const runtime = createTestTeamHubRuntime();
    const promoteSpy = vi.fn(({ params }) => ({
      work_item_id: "workitem-promoted-1",
      work_item_number: 42,
      suggestion: {
        id: params.suggestionId!,
        agent_actor_id: "actor-agent-codex",
        title: "Fix flaky CI job",
        summary: "Main branch failed twice",
        rationale: "Observed timeout in Go tests",
        category: "ci_failure",
        priority: "high",
        dedupe_key: "ci:main",
        source_url: "https://github.com/oldwinter/linger/actions/runs/99",
        status: "promoted",
        promoted_work_item_id: "workitem-promoted-1",
        created_at: "2026-12-04T08:00:00Z",
        updated_at: "2026-12-04T09:00:00Z",
      },
    }));

    let suggestions: Array<components["schemas"]["AgentLookAroundSuggestion"]> =
      [
        {
          id: "suggestion-1",
          agent_actor_id: "actor-agent-codex",
          title: "Fix flaky CI job",
          summary: "Main branch failed twice",
          rationale: "Observed timeout in Go tests",
          category: "ci_failure" as const,
          priority: "high" as const,
          dedupe_key: "ci:main",
          source_url: "https://github.com/oldwinter/linger/actions/runs/99",
          status: "open" as const,
          created_at: "2026-12-04T08:00:00Z",
          updated_at: "2026-12-04T08:00:00Z",
        },
        {
          id: "suggestion-2",
          agent_actor_id: "actor-agent-codex",
          title: "Review PR #253",
          summary: "Waiting 3 days for review",
          rationale: "",
          category: "pr_review" as const,
          priority: "medium" as const,
          dedupe_key: "pr:253",
          source_url: "https://github.com/oldwinter/linger/pull/253",
          status: "open" as const,
          created_at: "2026-12-04T07:00:00Z",
          updated_at: "2026-12-04T07:00:00Z",
        },
      ];

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        ({ query }) => {
          const status = query.get("status") ?? "open";
          const filtered =
            status === "all"
              ? suggestions
              : suggestions.filter((item) => item.status === status);
          return {
            items: filtered,
            active_count: suggestions.filter((item) => item.status === "open")
              .length,
            max_active_suggestions: 5,
            featured_suggestions_limit: 3,
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        (ctx) => {
          suggestions = suggestions.map((item) =>
            item.id === ctx.params.suggestionId
              ? {
                  ...item,
                  status: "promoted" as const,
                  promoted_work_item_id: "workitem-promoted-1",
                }
              : item,
          );
          return promoteSpy(ctx);
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/snooze",
        ({ params }) => {
          suggestions = suggestions.map((item) =>
            item.id === params.suggestionId
              ? {
                  ...item,
                  status: "snoozed" as const,
                  snoozed_until: "2026-12-05T09:00:00Z",
                }
              : item,
          );
          return suggestions.find((item) => item.id === params.suggestionId)!;
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
        ({ params }) => {
          suggestions = suggestions.map((item) =>
            item.id === params.suggestionId
              ? { ...item, status: "dismissed" as const }
              : item,
          );
          return suggestions.find((item) => item.id === params.suggestionId)!;
        },
      );

    renderSection(runtime);

    expect(await screen.findByText("Fix flaky CI job")).toBeVisible();
    expect(screen.getByText("2 / 5 active")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Promote suggestion: Fix flaky CI job",
      }),
    );
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledOnce());

    await waitFor(() =>
      expect(screen.queryByText("Fix flaky CI job")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Review PR #253")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Snooze suggestion: Review PR #253",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Review PR #253")).not.toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Snoozed" }));
    expect(await screen.findByText("Review PR #253")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Dismiss suggestion: Review PR #253",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Review PR #253")).not.toBeInTheDocument(),
    );
  });

  it("validates active window bounds, exposes aria-pressed on filters, and retries on load failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let failSuggestions = true;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
      () => {
        if (failSuggestions) {
          return new Response(JSON.stringify({ message: "db error" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return {
          items: [],
          active_count: 0,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
        };
      },
    );

    renderSection(runtime);

    expect(
      await screen.findByText("Could not load suggestions."),
    ).toBeVisible();
    const openFilter = screen.getByRole("button", { name: "Open" });
    expect(openFilter).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    failSuggestions = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("No suggestions match this filter yet."),
    ).toBeVisible();

    fireEvent.change(screen.getByLabelText("Window start (hour)"), {
      target: { value: "21" },
    });
    fireEvent.change(screen.getByLabelText("Window end (hour)"), {
      target: { value: "8" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    expect(
      await screen.findByText(
        "Window start hour must be earlier than window end hour.",
      ),
    ).toBeVisible();
  });

  it("uses data-theme status tokens, distinct unchecked switch styling, and active app locale for timestamps", async () => {
    const lastRunAt = "2026-12-04T09:30:00Z";
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        agent_actor_id: "actor-agent-codex",
        enabled: false,
        cadence_preset: "balanced",
        interval_hours: 4,
        active_hours_start: 8,
        active_hours_end: 21,
        timezone: "Asia/Shanghai",
        max_duration_sec: 120,
        scope_repos: [],
        scope_channels: [],
        last_status: "succeeded",
        last_run_at: lastRunAt,
        consecutive_failures: 0,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          items: [],
          active_count: 0,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
        }),
      );

    await setLanguage("zh-CN");
    renderSection(runtime);

    const readOnlyBadge = await screen.findByText(
      zhCN.agentLookAround.readOnlyBadge,
    );
    expect(readOnlyBadge.className).toContain(
      "text-[var(--app-status-success-text)]",
    );
    expect(readOnlyBadge.className).not.toContain("dark:");

    const toggle = await screen.findByRole("switch", {
      name: zhCN.agentLookAround.toggleLabel,
    });
    expect(toggle.className).toContain("h-10");
    expect(toggle.className).toContain("min-w-11");
    expect(toggle.className).toContain("md:h-9");
    const track = toggle.firstElementChild;
    expect(track?.className).toContain("border-app-border-interactive");
    expect(track?.firstElementChild?.className).toContain("bg-foreground/75");

    const expectedTime = new Date(lastRunAt).toLocaleString(
      formatLocale("zh-CN"),
      {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      },
    );
    expect(
      screen.getByText(
        zhCN.agentLookAround.lastRunAt.replace("{time}", expectedTime),
      ),
    ).toBeVisible();
  });

  it("handles null scope arrays, non-array items, and unknown enum values without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        agent_actor_id: "actor-agent-codex",
        enabled: true,
        cadence_preset: "weekdays_4h",
        interval_hours: 4,
        active_hours_start: 9,
        active_hours_end: 18,
        timezone: "UTC",
        max_duration_sec: 300,
        scope_repos: null,
        scope_channels: null,
        last_status: "warming_up",
        consecutive_failures: 0,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          items: [
            {
              id: "suggestion-unknown",
              agent_actor_id: "actor-agent-codex",
              title:
                "SuperLongUnbreakableTokenCheck_https://example.com/a/b/c/d/e/f/g/h",
              summary:
                "UnbreakableSummary_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              rationale:
                "UnbreakableRationale_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              category: "security_audit",
              priority: "critical_new",
              dedupe_key: "sec:1",
              status: "archived_v2",
              created_at: "2026-12-06T08:00:00Z",
              updated_at: "2026-12-06T08:00:00Z",
            },
          ],
          active_count: 1,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
        }),
      );

    renderSection(runtime);

    expect(await screen.findByText("warming_up")).toBeVisible();
    expect(screen.getByText("critical_new")).toBeVisible();
    expect(screen.getByText("security_audit")).toBeVisible();
    expect(screen.getByText("archived_v2")).toBeVisible();
    expect(screen.getByLabelText("Watched repositories")).toHaveValue("");
    expect(screen.getByLabelText("Watched channels")).toHaveValue("");

    const title = screen.getByText(
      "SuperLongUnbreakableTokenCheck_https://example.com/a/b/c/d/e/f/g/h",
    );
    expect(title.className).toContain("[overflow-wrap:anywhere]");
    expect(
      screen.getByText(
        "UnbreakableSummary_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ).className,
    ).toContain("[overflow-wrap:anywhere]");
    expect(
      screen.getByText(
        "UnbreakableRationale_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ).className,
    ).toContain("[overflow-wrap:anywhere]");
  });

  it("blocks saving with inline errors when required numeric schedule fields are cleared or out of range", async () => {
    const runtime = createTestTeamHubRuntime();
    const patchSpy = vi.fn();
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      (ctx) => {
        patchSpy(ctx.body);
        return ctx.body;
      },
    );

    renderSection(runtime);

    const maxDuration = await screen.findByLabelText("Max duration (sec)");
    fireEvent.change(maxDuration, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));

    expect(
      await screen.findByText(
        "Max duration must be a whole number between 60 and 1800 seconds.",
      ),
    ).toBeVisible();
    expect(maxDuration).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByText("Schedule saved.")).not.toBeInTheDocument();
    expect(patchSpy).not.toHaveBeenCalled();

    // Also validate custom interval when custom_hours preset is selected.
    fireEvent.click(screen.getByRole("combobox", { name: "Cadence" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Custom interval" }),
    );
    const interval = screen.getByLabelText("Interval (hours)");
    fireEvent.change(interval, { target: { value: "999" } });
    fireEvent.change(maxDuration, { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));

    expect(
      await screen.findByText(
        "Interval must be a whole number between 1 and 168 hours.",
      ),
    ).toBeVisible();
    expect(interval).toHaveAttribute("aria-invalid", "true");
    expect(patchSpy).not.toHaveBeenCalled();
  });

  it("lets the user undo a dismissed suggestion and commits dismiss when switching filters", async () => {
    const runtime = createTestTeamHubRuntime();
    const dismissSpy = vi.fn();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          items: [
            {
              id: "suggestion-undo",
              agent_actor_id: "actor-agent-codex",
              title: "Check stale release branch",
              summary: "Inactive for 14 days",
              rationale: "",
              category: "stale_branch" as const,
              priority: "low" as const,
              dedupe_key: "branch:old",
              status: "open" as const,
              created_at: "2026-12-06T08:00:00Z",
              updated_at: "2026-12-06T08:00:00Z",
            },
          ],
          active_count: 1,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
        ({ params }) => {
          dismissSpy(params.suggestionId);
          return {
            id: params.suggestionId!,
            status: "dismissed" as const,
          };
        },
      );

    renderSection(runtime);

    expect(await screen.findByText("Check stale release branch")).toBeVisible();
    const openFilter = screen.getByRole("button", { name: "Open" });
    expect(openFilter.className).toContain("min-h-9");
    expect(openFilter.className).toContain("md:min-h-8");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Dismiss suggestion: Check stale release branch",
      }),
    );
    expect(
      screen.queryByText("Check stale release branch"),
    ).not.toBeInTheDocument();
    expect(dismissSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByText("Check stale release branch")).toBeVisible();
    expect(dismissSpy).not.toHaveBeenCalled();

    // Dismiss again and switch tabs to flush the pending dismiss.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Dismiss suggestion: Check stale release branch",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismissed" }));
    await waitFor(() =>
      expect(dismissSpy).toHaveBeenCalledWith("suggestion-undo"),
    );
  });

  it("links promoted suggestions to their Work Item without leaking raw IDs and flushes pending dismiss on unmount", async () => {
    const runtime = createTestTeamHubRuntime();
    const dismissSpy = vi.fn();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        ({ query }) => {
          const status = query.get("status") ?? "open";
          const all: Array<components["schemas"]["AgentLookAroundSuggestion"]> =
            [
              {
                id: "suggestion-open",
                agent_actor_id: "actor-agent-codex",
                title: "Pending dismiss check",
                summary: "Should flush when panel unmounts",
                rationale: "",
                category: "ci_failure",
                priority: "high",
                dedupe_key: "ci:unmount",
                status: "open",
                created_at: "2026-12-06T08:00:00Z",
                updated_at: "2026-12-06T08:00:00Z",
              },
              {
                id: "suggestion-promoted",
                agent_actor_id: "actor-agent-codex",
                title: "Already promoted item",
                summary: "Loaded after page reload",
                rationale: "",
                category: "pr_review",
                priority: "medium",
                dedupe_key: "pr:promoted",
                status: "promoted",
                promoted_work_item_id: "wi_019abc1234567890",
                created_at: "2026-12-06T07:00:00Z",
                updated_at: "2026-12-06T07:00:00Z",
              },
            ];
          return {
            items:
              status === "all"
                ? all
                : all.filter((entry) => entry.status === status),
            active_count: 1,
            max_active_suggestions: 5,
            featured_suggestions_limit: 3,
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
        ({ params }) => {
          dismissSpy(params.suggestionId);
          return {
            id: params.suggestionId!,
            status: "dismissed" as const,
          };
        },
      );

    const view = renderSection(runtime);
    expect(await screen.findByText("Pending dismiss check")).toBeVisible();
    // Priority and category badges use readable text-xs instead of text-[10px].
    expect(screen.getByText("High").className).toContain("text-xs");
    expect(screen.getByText("CI failure").className).toContain("text-xs");

    fireEvent.click(screen.getByRole("button", { name: "Promoted" }));
    const promotedLink = await screen.findByRole("link", {
      name: "View Work Item",
    });
    expect(promotedLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/dashboard/wi_019abc1234567890",
    );
    expect(screen.queryByText(/wi_019abc1234567890/)).toBeNull();

    // Switch back to Open, click Dismiss, then unmount before undo countdown expires.
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(await screen.findByText("Pending dismiss check")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Dismiss suggestion: Pending dismiss check",
      }),
    );
    expect(dismissSpy).not.toHaveBeenCalled();

    view.unmount();
    await waitFor(() =>
      expect(dismissSpy).toHaveBeenCalledWith("suggestion-open"),
    );
  });

  it("omits interval_hours for fixed cadence presets and syncs explicit weekdays_only across daily, weekdays_4h, and custom_hours", async () => {
    const runtime = createTestTeamHubRuntime();
    const patchBodies: Array<Record<string, unknown>> = [];
    let currentConfig: Record<string, unknown> = {
      agent_actor_id: "actor-agent-codex",
      enabled: true,
      cadence_preset: "daily",
      interval_hours: 24,
      weekdays_only: false,
      active_hours_start: 8,
      active_hours_end: 20,
      timezone: "UTC",
      max_duration_sec: 600,
      max_active_suggestions: 5,
      featured_suggestions_limit: 3,
      consecutive_failures: 0,
      scope_repos: [],
      scope_channels: [],
      policy_mode: "read_only_sweep",
      last_status: "idle",
    };

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        () => currentConfig,
      )
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        ({ body }) => {
          const payload = body as Record<string, unknown>;
          patchBodies.push(payload);
          const preset =
            (payload.cadence_preset as string | undefined) ??
            (currentConfig.cadence_preset as string);
          const nextInterval =
            preset === "weekdays_4h"
              ? 4
              : preset === "daily"
                ? 24
                : ((payload.interval_hours as number | undefined) ??
                  (currentConfig.interval_hours as number));
          currentConfig = {
            ...currentConfig,
            ...payload,
            cadence_preset: preset,
            interval_hours: nextInterval,
          };
          return currentConfig;
        },
      );

    renderSection(runtime);

    // Loaded with daily (interval_hours: 24, weekdays_only: false).
    const weekdaysCheckbox = await screen.findByRole("checkbox", {
      name: "Weekdays only (Mon–Fri)",
    });
    expect(weekdaysCheckbox).not.toBeChecked();

    // Switch daily -> weekdays_4h: interval_hours MUST NOT be sent so stale 24 never overwrites preset.
    fireEvent.click(screen.getByRole("combobox", { name: "Cadence" }));
    fireEvent.click(
      await screen.findByRole("option", {
        name: "Every 4 hours (weekdays)",
      }),
    );
    expect(
      screen.queryByRole("checkbox", { name: "Weekdays only (Mon–Fri)" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    expect(await screen.findByText("Schedule saved.")).toBeVisible();
    expect(patchBodies[0]).toMatchObject({
      cadence_preset: "weekdays_4h",
      weekdays_only: true,
    });
    expect("interval_hours" in patchBodies[0]!).toBe(false);

    // Switch weekdays_4h -> daily: weekdays_only resets to false and interval_hours is omitted.
    fireEvent.click(screen.getByRole("combobox", { name: "Cadence" }));
    fireEvent.click(await screen.findByRole("option", { name: "Daily" }));
    const dailyWeekdays = screen.getByRole("checkbox", {
      name: "Weekdays only (Mon–Fri)",
    });
    expect(dailyWeekdays).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]).toMatchObject({
      cadence_preset: "daily",
      weekdays_only: false,
    });
    expect("interval_hours" in patchBodies[1]!).toBe(false);

    // Switch to custom_hours: sends explicit interval_hours and allows toggling weekdays_only.
    fireEvent.click(screen.getByRole("combobox", { name: "Cadence" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Custom interval" }),
    );
    const intervalInput = screen.getByLabelText("Interval (hours)");
    fireEvent.change(intervalInput, { target: { value: "6" } });
    const customWeekdays = screen.getByRole("checkbox", {
      name: "Weekdays only (Mon–Fri)",
    });
    expect(customWeekdays).not.toBeChecked();
    fireEvent.click(customWeekdays);
    expect(customWeekdays).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await waitFor(() => expect(patchBodies).toHaveLength(3));
    expect(patchBodies[2]).toMatchObject({
      cadence_preset: "custom_hours",
      interval_hours: 6,
      weekdays_only: true,
    });
  });

  it("renders read-only controls with localized hint and blocks all write mutations when canEdit is false", async () => {
    const runtime = createTestTeamHubRuntime();
    const patchSpy = vi.fn();
    const runSpy = vi.fn();
    const promoteSpy = vi.fn();
    const snoozeSpy = vi.fn();
    const dismissSpy = vi.fn();

    runtime.server
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        () => {
          patchSpy();
          return new Response(null, { status: 403 });
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
        () => {
          runSpy();
          return new Response(null, { status: 403 });
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          items: [
            {
              id: "sug-readonly-1",
              agent_actor_id: "actor-agent-codex",
              title: "Review workspace PR #1202",
              summary: "Colleagues can inspect without mutating",
              rationale: "",
              category: "pr_review" as const,
              priority: "high" as const,
              dedupe_key: "pr:1202",
              source_url: "https://github.com/oldwinter/linger/pull/1202",
              status: "open" as const,
              created_at: "2026-12-10T08:00:00Z",
              updated_at: "2026-12-10T08:00:00Z",
            },
          ],
          active_count: 1,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        () => {
          promoteSpy();
          return new Response(null, { status: 403 });
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/snooze",
        () => {
          snoozeSpy();
          return new Response(null, { status: 403 });
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
        () => {
          dismissSpy();
          return new Response(null, { status: 403 });
        },
      );

    renderSection(runtime, { canEdit: false });

    expect(
      await screen.findByText(
        "View-only: only this Agent's owner can change Look Around settings, run sweeps, or act on suggestions.",
      ),
    ).toBeVisible();
    expect(await screen.findByText("Review workspace PR #1202")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open source" })).toBeVisible();

    const runButton = screen.getByRole("button", { name: "Run sweep now" });
    const toggle = screen.getByRole("switch", {
      name: "Enable Look Around sweeps",
    });
    const saveButton = screen.getByRole("button", { name: "Save schedule" });
    const cadenceSelect = screen.getByRole("combobox", { name: "Cadence" });
    const timezoneInput = screen.getByLabelText("Timezone");

    expect(runButton).toBeDisabled();
    expect(toggle).toBeDisabled();
    expect(saveButton).toBeDisabled();
    expect(cadenceSelect).toBeDisabled();
    expect(timezoneInput).toBeDisabled();

    // Suggestion mutation controls are hidden for non-owners.
    expect(
      screen.queryByRole("button", { name: "Create Work Item" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Snooze 24h" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Dismiss" }),
    ).not.toBeInTheDocument();

    fireEvent.click(runButton);
    fireEvent.click(toggle);
    fireEvent.click(saveButton);
    expect(patchSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
    expect(promoteSpy).not.toHaveBeenCalled();
    expect(snoozeSpy).not.toHaveBeenCalled();
    expect(dismissSpy).not.toHaveBeenCalled();
  });

  it("displays, updates, counts, and clears focus_prompt via PATCH", async () => {
    const runtime = createTestTeamHubRuntime();
    const patchBodies: Array<Record<string, unknown>> = [];
    let currentConfig: Record<string, unknown> = {
      agent_actor_id: "actor-agent-codex",
      enabled: true,
      cadence_preset: "weekdays_4h",
      interval_hours: 4,
      weekdays_only: true,
      active_hours_start: 8,
      active_hours_end: 20,
      timezone: "UTC",
      max_duration_sec: 300,
      consecutive_failures: 0,
      focus_prompt: "Watch release branch CI",
      scope_repos: [],
      scope_channels: [],
      policy_mode: "read_only_sweep",
      last_status: "idle",
    };

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        () => currentConfig,
      )
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        ({ body }) => {
          const payload = body as Record<string, unknown>;
          patchBodies.push(payload);
          currentConfig = {
            ...currentConfig,
            focus_prompt: payload.clear_focus_prompt
              ? ""
              : (payload.focus_prompt ?? currentConfig.focus_prompt),
          };
          return currentConfig;
        },
      );

    renderSection(runtime);

    const focusInput = await screen.findByLabelText(
      "Focus guidance (optional)",
    );
    expect(focusInput).toHaveValue("Watch release branch CI");
    expect(screen.getByTestId("look-around-focus-counter")).toHaveTextContent(
      "23 / 1000",
    );

    fireEvent.change(focusInput, {
      target: { value: "Prioritize mobile crash regressions" },
    });
    expect(screen.getByTestId("look-around-focus-counter")).toHaveTextContent(
      "35 / 1000",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    expect(await screen.findByText("Schedule saved.")).toBeVisible();
    expect(patchBodies[0]).toMatchObject({
      focus_prompt: "Prioritize mobile crash regressions",
    });

    // Clear focus prompt and save -> sends clear_focus_prompt: true
    fireEvent.click(screen.getByRole("button", { name: "Clear focus" }));
    expect(focusInput).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]).toMatchObject({
      clear_focus_prompt: true,
    });
    expect("focus_prompt" in patchBodies[1]!).toBe(false);

    // P2-9: Removes UTF-16 maxLength so 600 emojis (1200 UTF-16 units, 600 Unicode code points)
    // can be saved, while 1001 emojis fail code-point validation.
    expect(focusInput).not.toHaveAttribute("maxlength");
    const sixHundredEmojis = "🔥".repeat(600);
    fireEvent.change(focusInput, { target: { value: sixHundredEmojis } });
    expect(screen.getByTestId("look-around-focus-counter")).toHaveTextContent(
      "600 / 1000",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await waitFor(() => expect(patchBodies).toHaveLength(3));
    expect(patchBodies[2]).toMatchObject({ focus_prompt: sixHundredEmojis });

    const overLimitEmojis = "🔥".repeat(1001);
    fireEvent.change(focusInput, { target: { value: overLimitEmojis } });
    expect(screen.getByTestId("look-around-focus-counter")).toHaveTextContent(
      "1001 / 1000",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    expect(
      await screen.findByText(
        "Focus guidance must be 1,000 characters or fewer.",
      ),
    ).toBeVisible();
    expect(patchBodies).toHaveLength(3);
  });

  it("avoids double horizontal inset around SettingsGroup and uses container-query responsive grid for narrow sidebars", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        agent_actor_id: "actor-agent-codex",
        enabled: true,
        cadence_preset: "weekdays_4h",
        interval_hours: 4,
        active_hours_start: 9,
        active_hours_end: 18,
        timezone: "UTC",
        max_duration_sec: 300,
        scope_repos: [],
        scope_channels: [],
        last_status: "idle",
        consecutive_failures: 0,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          items: [],
          active_count: 0,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
        }),
      );

    renderSection(runtime);

    const section = await screen.findByRole("region", { name: "Look Around" });
    expect(section).not.toHaveClass("px-1.5");

    const form = await screen.findByRole("button", { name: "Save schedule" });
    const formEl = form.closest("form");
    expect(formEl).toHaveClass("@container/lookaround");
    expect(formEl?.parentElement).toHaveClass("px-1.5");
  });
});
