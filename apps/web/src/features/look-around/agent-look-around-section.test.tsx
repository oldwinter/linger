import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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

function renderSection(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    runtime,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentLookAroundSection
            agentId="actor-agent-codex"
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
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

    const promoteButtons = screen.getAllByRole("button", {
      name: "Create Work Item",
    });
    fireEvent.click(promoteButtons[0]!);
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledOnce());

    await waitFor(() =>
      expect(screen.queryByText("Fix flaky CI job")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Review PR #253")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Snooze 24h" }));
    await waitFor(() =>
      expect(screen.queryByText("Review PR #253")).not.toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Snoozed" }));
    expect(await screen.findByText("Review PR #253")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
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
    expect(toggle.className).toContain("border-app-border-interactive");
    expect(toggle.firstElementChild?.className).toContain("bg-foreground/75");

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
});
