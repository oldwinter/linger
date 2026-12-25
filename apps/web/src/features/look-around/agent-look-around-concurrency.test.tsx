// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentLookAroundSection } from "./agent-look-around-section";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("AgentLookAroundSection synchronous concurrency locks (#1283)", () => {
  it("deduplicates same-frame double-clicks on Run Now, Promote, and Snooze", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const agentId = "agent-lookaround-1";

    const config = {
      agent_id: agentId,
      tenant_id: tenantId,
      enabled: true,
      cadence_preset: "weekdays_4h",
      interval_hours: 4,
      weekdays_only: true,
      active_hours_start: 9,
      active_hours_end: 18,
      timezone: "UTC",
      max_duration_sec: 300,
      scope_repos: ["oldwinter/linger"],
      scope_channels: [],
      focus_prompt: "",
      last_status: "idle",
      consecutive_failures: 0,
      featured_suggestions_limit: 3,
      updated_at: "2026-12-15T00:00:00Z",
    };

    const suggestion = {
      id: "sug-1",
      agent_id: agentId,
      tenant_id: tenantId,
      title: "Review failing CI workflow",
      summary: "Workflow failed on web-static.",
      rationale: "Blocks release branch.",
      priority: "high",
      category: "ci_failure",
      status: "open",
      created_at: "2026-12-15T00:00:00Z",
      updated_at: "2026-12-15T00:00:00Z",
    };

    const promoteDeferred = createDeferred<unknown>();
    const snoozeDeferred = createDeferred<unknown>();
    const runDeferred = createDeferred<unknown>();

    const promoteSpy = vi.fn(() => promoteDeferred.promise);
    const snoozeSpy = vi.fn(() => snoozeDeferred.promise);
    const runSpy = vi.fn(() => runDeferred.promise);

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      () => config,
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
      () => ({
        items: [suggestion],
        active_count: 1,
        max_active_suggestions: 10,
        featured_suggestions_limit: 3,
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
      () => runSpy(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
      () => promoteSpy(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/snooze",
      () => snoozeSpy(),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AgentLookAroundSection agentId={agentId} tenantId={tenantId} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const promoteBtn = await screen.findByRole("button", {
      name: /^Promote suggestion:/i,
    });
    const snoozeBtn = screen.getByRole("button", {
      name: /^Snooze suggestion:/i,
    });
    const runNowBtn = screen.getByRole("button", { name: /^run sweep now$/i });

    // Rapid same-frame double-click on Run Now -> single POST.
    fireEvent.click(runNowBtn);
    fireEvent.click(runNowBtn);
    await waitFor(() => expect(runSpy).toHaveBeenCalledTimes(1));
    runDeferred.resolve({ status: "queued", config });
    await waitFor(() => expect(runNowBtn).toBeEnabled());
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Rapid same-frame double-click on Promote (and simultaneous Snooze on same item) -> single POST.
    fireEvent.click(promoteBtn);
    fireEvent.click(promoteBtn);
    fireEvent.click(snoozeBtn);
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledTimes(1));
    expect(snoozeSpy).toHaveBeenCalledTimes(0);

    promoteDeferred.resolve({
      suggestion: { ...suggestion, status: "promoted" },
      work_item_number: 42,
    });
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledTimes(1));
    expect(snoozeSpy).toHaveBeenCalledTimes(0);
  });
});
