import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { LiveCenterAgentOption } from "./live-center-model";
import { LiveCenterUpNextSection } from "./live-center-up-next";

function teamHubErrorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    headers: { "Content-Type": "application/json" },
    status,
  });
}

const agentOptions: LiveCenterAgentOption[] = [
  {
    actorId: "actor-codex",
    count: 1,
    displayName: "Codex",
    roomId: "room-codex",
  },
  {
    actorId: "actor-atlas",
    count: 1,
    displayName: "Atlas",
    roomId: "room-atlas",
  },
];

describe("LiveCenterUpNextSection", () => {
  beforeEach(() => {
    clearToasts();
  });

  afterEach(async () => {
    clearToasts();
    await setLanguage("en");
  });

  it("survives Go JSON null suggestion lists and nullable title/summary/agent fields with localized fallback", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        enabled: true,
        interval_minutes: 60,
        last_status: "idle",
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        ({ params }) => {
          if (params.agentId === "actor-atlas") {
            return {
              active_count: 0,
              featured_suggestions_limit: 3,
              items: null,
              max_active_suggestions: 10,
            };
          }
          return {
            active_count: 2,
            featured_suggestions_limit: 3,
            items: [
              null,
              {
                id: "sug-null-title",
                status: "open",
                summary: "Check stale staging branch",
                title: null,
              },
              {
                id: "sug-all-null",
                status: "open",
                summary: null,
                title: null,
              },
            ],
            max_active_suggestions: 10,
          };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const malformedAgents = [
      null,
      { actorId: "actor-codex", count: 1, displayName: null, roomId: null },
      agentOptions[1],
    ] as unknown as LiveCenterAgentOption[];

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterUpNextSection
            agentActorId={null}
            agentOptions={malformedAgents}
            query=""
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Untitled suggestion")).toBeVisible();
    expect(
      screen.getByTestId("live-center-suggestion-sug-null-title"),
    ).toHaveTextContent("Check stale staging branch");

    await setLanguage("zh-CN");
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterUpNextSection
            agentActorId={null}
            agentOptions={malformedAgents}
            query=""
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.getByText(zhCN.actionCenter.untitledSuggestion),
    ).toBeVisible();
  });

  it("isolates per-item concurrency locks so acting on Suggestion B while Suggestion A is in flight never unlocks Suggestion A", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const onPromoted = vi.fn();

    const promoteCalls: string[] = [];
    const dismissCalls: string[] = [];
    const promoteResolvers = new Map<string, () => void>();
    const dismissResolvers = new Map<string, () => void>();

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        enabled: true,
        interval_minutes: 60,
        last_status: "idle",
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        ({ params }) => ({
          active_count: params.agentId === "actor-codex" ? 2 : 0,
          featured_suggestions_limit: 3,
          items:
            params.agentId === "actor-codex"
              ? [
                  {
                    created_at: "2026-12-12T10:00:00Z",
                    id: "sug-a",
                    status: "open",
                    summary: "Fix flaky unit test",
                    title: "Stabilize CI suite",
                  },
                  {
                    created_at: "2026-12-12T10:05:00Z",
                    id: "sug-b",
                    status: "open",
                    summary: "Remove dead feature flag",
                    title: "Clean up old flag",
                  },
                ]
              : [],
          max_active_suggestions: 10,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        ({ params }) => {
          const id = params.suggestionId!;
          promoteCalls.push(id);
          return new Promise((resolve) => {
            promoteResolvers.set(id, () =>
              resolve({ work_item_id: `wi-${id}` }),
            );
          });
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
        ({ params }) => {
          const id = params.suggestionId!;
          dismissCalls.push(id);
          return new Promise((resolve) => {
            dismissResolvers.set(id, () => resolve({ status: "dismissed" }));
          });
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterUpNextSection
            agentActorId={null}
            agentOptions={[agentOptions[0]!]}
            onPromoted={onPromoted}
            query=""
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const cardA = await screen.findByTestId("live-center-suggestion-sug-a");
    const cardB = screen.getByTestId("live-center-suggestion-sug-b");
    const startA = within(cardA).getByRole("button", { name: "Start" });
    const dismissA = within(cardA).getByRole("button", { name: /Dismiss/ });
    const dismissB = within(cardB).getByRole("button", { name: /Dismiss/ });

    // Start Suggestion A -> A's Start and Dismiss both lock while B stays unlocked.
    fireEvent.click(startA);
    await waitFor(() => expect(startA).toBeDisabled());
    expect(dismissA).toBeDisabled();
    expect(dismissB).not.toBeDisabled();

    // Dismiss Suggestion B while Suggestion A is still in flight -> A MUST remain disabled.
    fireEvent.click(dismissB);
    await waitFor(() => expect(dismissB).toBeDisabled());
    expect(startA).toBeDisabled();
    expect(dismissA).toBeDisabled();

    // Clicking A again cannot fire a duplicate promote or dismiss request.
    fireEvent.click(startA);
    fireEvent.click(dismissA);
    expect(promoteCalls).toEqual(["sug-a"]);
    expect(dismissCalls).toEqual(["sug-b"]);

    // Settling Suggestion B first unlocks B while keeping A locked.
    dismissResolvers.get("sug-b")?.();
    await waitFor(() => expect(dismissB).not.toBeDisabled());
    expect(startA).toBeDisabled();
    expect(dismissA).toBeDisabled();

    // Settling Suggestion A unlocks A and invokes onPromoted once.
    promoteResolvers.get("sug-a")?.();
    await waitFor(() => expect(startA).not.toBeDisabled());
    expect(onPromoted).toHaveBeenCalledWith("wi-sug-a");
    expect(promoteCalls).toEqual(["sug-a"]);
  });

  it("surfaces danger toasts and releases locks on HTTP 500/409 errors for Start, Dismiss, and Look now", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let promoteAttempt = 0;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        enabled: true,
        interval_minutes: 60,
        last_status: "idle",
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          active_count: 1,
          featured_suggestions_limit: 3,
          items: [
            {
              created_at: "2026-12-12T10:00:00Z",
              id: "sug-err",
              status: "open",
              summary: "Check failing pipeline",
              title: "Investigate deploy failure",
            },
          ],
          max_active_suggestions: 10,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        () => {
          promoteAttempt += 1;
          return promoteAttempt === 1
            ? teamHubErrorResponse(500, "INTERNAL_ERROR", "Backend error")
            : teamHubErrorResponse(
                409,
                "CONFLICT",
                "Suggestion was already promoted",
              );
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
        () => teamHubErrorResponse(500, "INTERNAL_ERROR", "Dismiss failed"),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
        () => teamHubErrorResponse(500, "INTERNAL_ERROR", "Sweep unavailable"),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterUpNextSection
            agentActorId={null}
            agentOptions={[agentOptions[0]!]}
            query=""
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const card = await screen.findByTestId("live-center-suggestion-sug-err");
    const startBtn = within(card).getByRole("button", { name: "Start" });
    const dismissBtn = within(card).getByRole("button", { name: /Dismiss/ });
    const lookNowBtn = screen.getByRole("button", { name: "Look now" });

    // HTTP 500 on Start surfaces danger toast and unlocks item.
    fireEvent.click(startBtn);
    await waitFor(() =>
      expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
        true,
      ),
    );
    expect(startBtn).not.toBeDisabled();

    // HTTP 409 on Start surfaces conflict danger toast and unlocks item.
    clearToasts();
    fireEvent.click(startBtn);
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.tone === "danger" &&
            toast.message.includes("Suggestion was already promoted"),
        ),
      ).toBe(true),
    );
    expect(startBtn).not.toBeDisabled();

    // HTTP 500 on Dismiss surfaces danger toast and unlocks item.
    clearToasts();
    fireEvent.click(dismissBtn);
    await waitFor(() =>
      expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
        true,
      ),
    );
    expect(dismissBtn).not.toBeDisabled();

    // HTTP 500 on Look now surfaces danger toast and unlocks button.
    clearToasts();
    fireEvent.click(lookNowBtn);
    await waitFor(() =>
      expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
        true,
      ),
    );
    await waitFor(() => expect(lookNowBtn).not.toBeDisabled());
  });

  it("hides Look now, Start, and Dismiss for non-manageable colleague Agents and skips config fetches for them", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const configFetchedIds: string[] = [];
    const runTargets: string[] = [];

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        ({ params }) => {
          configFetchedIds.push(params.agentId!);
          return {
            enabled: true,
            interval_hours: 4,
            last_status: "idle",
          };
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        ({ params }) => ({
          active_count: 1,
          featured_suggestions_limit: 3,
          items: [
            {
              created_at: "2026-12-12T10:00:00Z",
              id: `sug-${params.agentId}`,
              status: "open",
              summary: "Workspace suggestion",
              title: `Suggestion from ${params.agentId}`,
            },
          ],
          max_active_suggestions: 10,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
        ({ params }) => {
          runTargets.push(params.agentId!);
          return { status: "queued" };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterUpNextSection
            agentActorId={null}
            agentOptions={[
              { ...agentOptions[0]!, canManage: false },
              { ...agentOptions[1]!, canManage: false },
            ]}
            query=""
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const codexCard = await screen.findByTestId(
      "live-center-suggestion-sug-actor-codex",
    );
    expect(
      within(codexCard).queryByRole("button", { name: "Start" }),
    ).not.toBeInTheDocument();
    expect(
      within(codexCard).queryByRole("button", { name: /Dismiss/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Look now" }),
    ).not.toBeInTheDocument();
    expect(configFetchedIds).toEqual([]);
    expect(runTargets).toEqual([]);
  });
});
