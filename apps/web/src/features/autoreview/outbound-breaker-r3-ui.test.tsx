import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  PrivacyRouterClient,
  PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import { PrivacyRouterPage } from "@/features/privacy-router/privacy-router-page";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  type AutoReviewBreakerAlert,
  type AutoReviewBreakerResetResponse,
  type AutoReviewClient,
  type AutoReviewOverviewResponse,
  sanitizeAutoReviewBreakerAlerts,
} from "./api";
import { AutoreviewConsoleSection } from "./autoreview-console-section";
import { autoreviewMessages } from "./autoreview.messages";
import { OutboundBreakerAlertBanner } from "./outbound-breaker-alert-banner";
import { OutboundBreakerAlertHost } from "./outbound-breaker-alert-host";
import {
  autoreviewOverviewQueryKey,
  getAutoreviewSourceId,
  getTrackedAutoreviewScopeCount,
} from "./queries";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetLanguageForTest();
});

const makeQc = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

function makeAlert(
  target: string,
  overrides: Partial<AutoReviewBreakerAlert> = {},
): AutoReviewBreakerAlert {
  return {
    can_manual_reset: true,
    consecutive_errors: 3,
    cooldown_until: "2026-12-31T12:00:00Z",
    kind: "explicit_denial",
    last_status_code: 403,
    limit_per_hour: 80,
    limit_per_minute: 15,
    manual_resume_required: true,
    reason: "explicit_denial",
    requests_last_hour: 4,
    requests_last_minute: 2,
    source: "local_daemon",
    state: "halted",
    target,
    tripped_at: "2026-12-31T11:55:00Z",
    ...overrides,
  };
}

function makeOverview(
  computerId: string,
  alerts: AutoReviewBreakerAlert[],
): AutoReviewOverviewResponse {
  return {
    autonomy_categories: [],
    circuit_breaker_alerts: alerts,
    circuit_breaker_targets: [],
    computer_id: computerId,
    config: {
      circuit_breaker: {
        base_cooldown_seconds: 60,
        consecutive_error_threshold: 3,
        enabled: true,
        max_cooldown_seconds: 900,
        max_requests_per_hour: 80,
        max_requests_per_minute: 15,
      },
      enabled: true,
      local_model: { prefer_local_model: false },
    },
    enterprise_lock: {
      disable_graduated_autonomy: false,
      locked: false,
      policy_version: "",
    },
    irreversible_boundaries: ["outbound_send"],
    local_model_status: { ready: false, zero_egress_verified: true },
    online: true,
    personal_rules: [],
    recent_audits: [],
    supported: true,
  };
}

function makeClient(
  overrides: Partial<AutoReviewClient> = {},
): AutoReviewClient {
  return {
    deleteRule: vi.fn(),
    evaluateDryRun: vi.fn(),
    getOverview: vi.fn().mockResolvedValue(makeOverview("comp-a", [])),
    resetBreaker: vi.fn().mockResolvedValue({
      circuit_breaker_alerts: [],
      circuit_breaker_targets: [],
      cleared: 1,
      target: "x.northstar.example",
    }),
    revokeAutonomy: vi.fn(),
    updateConfig: vi.fn().mockResolvedValue(makeOverview("comp-a", [])),
    upsertRule: vi.fn(),
    ...overrides,
  };
}

function makePrivacyClient(computerId = "comp-a"): PrivacyRouterClient {
  const overview: PrivacyRouterOverview = {
    classifier_status: {
      active_engine: "hot_llm",
      hot_llm_available: true,
      hot_llm_model: "qwen3-8b-mlx",
    },
    computer_id: computerId,
    glossary: [{ category: "COMPANY", term: "Northstar", whole_word: true }],
    pending_decisions: [],
    policy: {
      block_categories: ["PRIVATE_KEY"],
      classifier_engine: "hot_llm",
      local_classifier_enabled: true,
      max_high_risk_before_block: 0,
      mode: "standard",
    },
    pricing_models: [],
    savings: {
      local_offload_ratio_pct: 75,
      monthKey: "2026-12",
      month_cloud_spent_usd: 1.5,
      month_saved_usd: 12,
      per_task: [],
      referenceModelId: "claude-sonnet-4-5",
      total_cloud_calls: 2,
      total_escalated_calls: 0,
      total_local_calls: 10,
      total_saved_tokens: 100_000,
      updated_at: "2026-12-30T12:00:00Z",
    },
    session_audit: {
      allowed_count: 1,
      blocked_count: 0,
      entity_counts: {},
      last_activity: "2026-12-30T12:00:00Z",
      pseudonymized_count: 1,
      session_id: "sess-1",
      total_masked: 1,
      total_rehydrated: 1,
      total_requests: 2,
    },
  };
  return {
    getOverview: vi.fn().mockResolvedValue(overview),
    purgeSessionVault: vi.fn().mockResolvedValue(undefined),
    setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
    submitDecision: vi.fn().mockResolvedValue(undefined),
    updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
    updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
  };
}

describe("Outbound breaker R3 dedup priority, store lifecycle, and UI invariants", () => {
  it("prioritizes resumable alerts over non-resumable denials regardless of order and strips bogus reasons (R2-P2-03, R2-P3-03)", () => {
    const nonResumableDenial = makeAlert("api.northstar.example", {
      can_manual_reset: false,
      kind: "explicit_denial",
      manual_resume_required: true,
      reason: "explicit_denial",
      state: "halted",
    });
    const resumableTransient = makeAlert("api.northstar.example", {
      can_manual_reset: true,
      kind: "transient_halt",
      manual_resume_required: true,
      reason: "transient_limit",
      state: "halted",
    });

    const firstOrder = sanitizeAutoReviewBreakerAlerts([
      nonResumableDenial,
      resumableTransient,
    ]);
    const reverseOrder = sanitizeAutoReviewBreakerAlerts([
      resumableTransient,
      nonResumableDenial,
    ]);
    expect(firstOrder).toHaveLength(1);
    expect(firstOrder[0]?.can_manual_reset).toBe(true);
    expect(firstOrder[0]?.kind).toBe("transient_halt");
    expect(reverseOrder).toEqual(firstOrder);

    const bogusReason = sanitizeAutoReviewBreakerAlerts([
      {
        can_manual_reset: true,
        reason: "bogus",
        state: "halted",
        target: "bogus.northstar.example",
      },
    ]);
    expect(bogusReason).toHaveLength(1);
    expect(bogusReason[0]?.reason).toBe("");
  });

  it("suppresses duplicate initial Auto-review error in expanded Engineering Mode while keeping standalone error card (R2-P3-01)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.allowUnhandledRoutes();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      () => teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE", "Offline"),
    );
    render(
      <StrictMode>
        <QueryClientProvider client={makeQc()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={
                {
                  busy: false,
                  choose: vi.fn(),
                  ComposerTools: () => null,
                  createRoom: vi.fn(),
                  direct: false,
                  inChat: false,
                  mode: "expert",
                  openActions: vi.fn(),
                  openSearch: vi.fn(),
                  openSettings: vi.fn(),
                  pending: 0,
                  rooms: [],
                  simple: false,
                } as unknown as NonNullable<
                  React.ContextType<typeof InterfaceContext>
                >
              }
            >
              <MemoryRouter
                initialEntries={[
                  "/t/tenant-1/settings/privacy-router?computer=comp-a",
                ]}
              >
                <Routes>
                  <Route
                    element={
                      <PrivacyRouterPage
                        client={makePrivacyClient("comp-a")}
                        computerId="comp-a"
                        tenantId="tenant-1"
                      />
                    }
                    path="/t/:tenantId/settings/privacy-router"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      await screen.findByTestId("outbound-breaker-load-error"),
    ).toBeVisible();
    const details = await screen.findByTestId("privacy-advanced-tools");
    fireEvent.click(details.querySelector("summary")!);
    expect(
      screen.getAllByText(autoreviewMessages.loadFailed.source),
    ).toHaveLength(1);
    expect(
      within(details).queryByTestId("autoreview-console-section"),
    ).not.toBeInTheDocument();
  });

  it("prunes idle scopes, bounds idle error scopes, and auto-clears target-scoped reset errors when target clears (R2-P3-02)", async () => {
    const qcStore = makeQc();
    let currentAlerts = [makeAlert("x.northstar.example")];
    const errClient = makeClient({
      getOverview: vi
        .fn()
        .mockImplementation(async () => makeOverview("comp-x", currentAlerts)),
      resetBreaker: vi.fn().mockRejectedValue(
        new TeamHubError({
          code: "FORBIDDEN",
          message: "Denied",
          status: 403,
        }),
      ),
    });

    const hostView = render(
      <StrictMode>
        <QueryClientProvider client={qcStore}>
          <OutboundBreakerAlertHost
            client={errClient}
            computerId="comp-x"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );
    fireEvent.click(
      await screen.findByTestId("breaker-reset-x.northstar.example"),
    );
    expect(await screen.findByTestId("breaker-reset-error")).toBeVisible();

    // Authoritative alerts move [X] -> [Y]: stale X error clears automatically.
    currentAlerts = [makeAlert("y.northstar.example")];
    await qcStore.refetchQueries({
      exact: true,
      queryKey: autoreviewOverviewQueryKey(
        "tenant-1",
        "comp-x",
        getAutoreviewSourceId(errClient),
      ),
    });
    expect(
      await screen.findByTestId("breaker-alert-y.northstar.example"),
    ).toBeVisible();
    expect(screen.queryByTestId("breaker-reset-error")).not.toBeInTheDocument();

    hostView.unmount();
    expect(getTrackedAutoreviewScopeCount(qcStore)).toBe(0);

    for (let i = 0; i < 20; i += 1) {
      const failClient = makeClient({
        getOverview: vi
          .fn()
          .mockResolvedValue(
            makeOverview(`comp-${i}`, [makeAlert(`t${i}.northstar.example`)]),
          ),
        resetBreaker: vi.fn().mockRejectedValue(new Error(`failed-${i}`)),
      });
      const v = render(
        <QueryClientProvider client={qcStore}>
          <OutboundBreakerAlertHost
            client={failClient}
            computerId={`comp-${i}`}
            tenantId="tenant-1"
          />
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId(`breaker-reset-t${i}.northstar.example`),
      );
      await screen.findByTestId("breaker-reset-error");
      v.unmount();
    }
    expect(getTrackedAutoreviewScopeCount(qcStore)).toBeLessThanOrEqual(16);
  });

  it("enforces strict cleared validation, syncs cooldown clock immediately after long halt mount, and produces collision-free test IDs (R2-P3-04..06)", async () => {
    for (const [resp, expectNotice] of [
      [
        {
          cleared: "0",
          target: "b.example",
        } as unknown as AutoReviewBreakerResetResponse,
        false,
      ],
      [
        {
          cleared: Number.NaN,
          target: "b.example",
        } as unknown as AutoReviewBreakerResetResponse,
        false,
      ],
      [
        { target: "b.example" } as unknown as AutoReviewBreakerResetResponse,
        false,
      ],
      [
        {
          circuit_breaker_alerts: [],
          target: "b.example",
        } as unknown as AutoReviewBreakerResetResponse,
        true,
      ],
    ] as const) {
      const testClient = makeClient({
        getOverview: vi
          .fn()
          .mockResolvedValue(makeOverview("comp-b", [makeAlert("b.example")])),
        resetBreaker: vi.fn().mockResolvedValue(resp),
      });
      render(
        <StrictMode>
          <QueryClientProvider client={makeQc()}>
            <AutoreviewConsoleSection
              client={testClient}
              computerId="comp-b"
              tenantId="tenant-1"
            />
          </QueryClientProvider>
        </StrictMode>,
      );
      fireEvent.click(await screen.findByTestId("breaker-reset-b.example"));
      await waitFor(() => expect(testClient.resetBreaker).toHaveBeenCalled());
      if (expectNotice) {
        expect(
          await screen.findByText(/Restored outbound access for b\.example/),
        ).toBeVisible();
      } else {
        expect(
          screen.queryByText(/Restored outbound access/),
        ).not.toBeInTheDocument();
      }
      cleanup();
    }

    // R2-P3-05: Halt-only banner mounted for 1 hour immediately shows 10s (never 1h) when cooldown arrives.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T12:00:00Z"));
    const bannerView = render(
      <OutboundBreakerAlertBanner
        alerts={[makeAlert("halted.northstar.example")]}
        isResetting={false}
        onResetAll={vi.fn()}
        onResetTarget={vi.fn()}
      />,
    );
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3_600_000);
    bannerView.rerender(
      <OutboundBreakerAlertBanner
        alerts={[
          makeAlert("halted.northstar.example"),
          makeAlert("cool.northstar.example", {
            can_manual_reset: false,
            cooldown_until: "2026-12-31T13:00:10Z",
            kind: "rate_limit_cooldown",
            manual_resume_required: false,
            reason: "upstream_rate_limited",
            state: "cooldown",
          }),
        ]}
        isResetting={false}
        onResetAll={vi.fn()}
        onResetTarget={vi.fn()}
      />,
    );
    const coolRow = screen.getByTestId("breaker-alert-cool.northstar.example");
    expect(coolRow).toHaveTextContent("10s");
    expect(coolRow).not.toHaveTextContent("1h");
    cleanup();
    vi.useRealTimers();

    // R2-P3-06: Collision-free data-testid encoding across hyphenated and slash targets.
    render(
      <OutboundBreakerAlertBanner
        alerts={[
          makeAlert("shared.example", { source: "teamhub" }),
          makeAlert("shared.example", { source: "local_daemon" }),
          makeAlert("teamhub-shared.example", { source: "daemon" }),
          makeAlert("src/teamhub/shared.example", { source: "daemon" }),
        ]}
        isResetting={false}
        onResetAll={vi.fn()}
        onResetTarget={vi.fn()}
      />,
    );
    const rowIds = screen
      .getAllByRole("listitem")
      .map((el) => el.getAttribute("data-testid"));
    expect(new Set(rowIds).size).toBe(4);
    expect(
      screen.getByTestId("breaker-alert-src/teamhub/shared.example"),
    ).toBeVisible();
    expect(
      screen.getByTestId("breaker-alert-src/local_daemon/shared.example"),
    ).toBeVisible();
    expect(
      screen.getByTestId("breaker-alert-teamhub-shared.example"),
    ).toBeVisible();
    expect(
      screen.getByTestId(
        "breaker-alert-src/daemon/src%2Fteamhub%2Fshared.example",
      ),
    ).toBeVisible();
  });
});
