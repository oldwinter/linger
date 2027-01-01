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
import { StrictMode, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type AutoReviewBreakerAlert,
  type AutoReviewClient,
  type AutoReviewOverviewResponse,
  createAutoReviewClient,
  sanitizeAutoReviewBreakerAlerts,
} from "@/features/autoreview/api";
import { AutoreviewConsoleSection } from "@/features/autoreview/autoreview-console-section";
import { autoreviewMessages } from "@/features/autoreview/autoreview.messages";
import { OutboundBreakerAlertBanner } from "@/features/autoreview/outbound-breaker-alert-banner";
import {
  autoreviewOverviewQueryKey,
  getAutoreviewSourceId,
} from "@/features/autoreview/queries";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type { PrivacyRouterClient, PrivacyRouterOverview } from "./api";
import { PrivacyRouterPage } from "./privacy-router-page";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makePrivacyOverview(computerId = "comp-a"): PrivacyRouterOverview {
  return {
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
}

function makePrivacyClient(computerId = "comp-a"): PrivacyRouterClient {
  const overview = makePrivacyOverview(computerId);
  return {
    getOverview: vi.fn().mockResolvedValue(overview),
    purgeSessionVault: vi.fn().mockResolvedValue(undefined),
    setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
    submitDecision: vi.fn().mockResolvedValue(undefined),
    updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
    updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
  };
}

function makeBreakerAlert(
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
    requests_last_hour: 10,
    requests_last_minute: 4,
    retry_after_until: "2026-12-31T12:00:00Z",
    source: "local_daemon",
    state: "halted",
    target,
    tripped_at: "2026-12-31T11:45:00Z",
    ...overrides,
  };
}

function makeAutoreviewOverview(
  computerId: string,
  alerts: unknown[],
  overrides: Partial<AutoReviewOverviewResponse> = {},
): AutoReviewOverviewResponse {
  return {
    autonomy_categories: [],
    circuit_breaker_alerts: alerts as AutoReviewBreakerAlert[],
    circuit_breaker_targets: [],
    computer_id: computerId,
    config: {
      circuit_breaker: {
        base_cooldown_seconds: 900,
        consecutive_error_threshold: 3,
        enabled: true,
        max_cooldown_seconds: 7200,
        max_requests_per_hour: 80,
        max_requests_per_minute: 15,
      },
      enabled: true,
      local_model: {
        prefer_local_model: false,
      },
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
    ...overrides,
  };
}

function makeInterfaceContextValue(mode: "simple" | "expert") {
  return {
    busy: false,
    choose: vi.fn(),
    ComposerTools: () => null,
    createRoom: vi.fn(),
    direct: false,
    inChat: false,
    mode,
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    rooms: [],
    simple: mode === "simple",
  } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;
}

function createHarness(options: {
  readonly mode: "simple" | "expert";
  readonly tenantId?: string;
  readonly computerId?: string;
  readonly queryClient?: QueryClient;
  readonly runtime?: ReturnType<typeof createTestTeamHubRuntime>;
  readonly privacyClient?: PrivacyRouterClient;
}) {
  const tenantId = options.tenantId ?? "tenant-northstar";
  const computerId = options.computerId ?? "comp-a";
  const runtime = options.runtime ?? createTestTeamHubRuntime();
  runtime.server.allowUnhandledRoutes();
  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const privacyClient = options.privacyClient ?? makePrivacyClient(computerId);

  function Wrapper({
    children,
    currentMode = options.mode,
    routeComputerId = computerId,
    routeTenantId = tenantId,
  }: {
    readonly children?: ReactNode;
    readonly currentMode?: "simple" | "expert";
    readonly routeComputerId?: string;
    readonly routeTenantId?: string;
  }) {
    return (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={makeInterfaceContextValue(currentMode)}
            >
              <MemoryRouter
                initialEntries={[
                  `/t/${routeTenantId}/settings/privacy-router${routeComputerId ? `?computer=${routeComputerId}` : ""}`,
                ]}
              >
                <Routes>
                  <Route
                    element={
                      children ?? (
                        <PrivacyRouterPage
                          client={privacyClient}
                          computerId={routeComputerId}
                          tenantId={routeTenantId}
                        />
                      )
                    }
                    path="/t/:tenantId/settings/privacy-router"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );
  }

  return {
    privacyClient,
    queryClient,
    runtime,
    Wrapper,
  };
}

describe("PrivacyRouterPage hoisted OutboundBreakerAlertBanner", () => {
  it("renders hoisted banner in Everyday Mode with double-click lock and inline error handling", async () => {
    const harness = createHarness({ mode: "simple" });
    let activeAlerts: AutoReviewBreakerAlert[] = [
      makeBreakerAlert("docs.northstar.example", {
        kind: "explicit_denial",
        last_status_code: 403,
        manual_resume_required: true,
        reason: "explicit_denial",
      }),
      makeBreakerAlert("api.northstar.example", {
        kind: "transient_halt",
        last_status_code: 503,
        manual_resume_required: true,
        reason: "transient_limit",
      }),
    ];

    let resolveReset!: (value: unknown) => void;
    const resetTargets: string[] = [];
    let shouldFailNextReset = false;

    harness.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) => makeAutoreviewOverview(params.computerId!, activeAlerts),
    );
    harness.runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
      ({ body }) => {
        const target = (body as { target?: string } | undefined)?.target ?? "";
        resetTargets.push(target);
        if (shouldFailNextReset) {
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Temporarily unavailable",
          );
        }
        return new Promise((resolve) => {
          resolveReset = resolve;
        });
      },
    );

    render(<harness.Wrapper />);

    const banner = await screen.findByTestId("outbound-breaker-alert-banner");
    expect(banner).toBeVisible();
    expect(
      screen.queryByTestId("privacy-advanced-tools"),
    ).not.toBeInTheDocument();

    const docsResetBtn = screen.getByRole("button", {
      name: "Resume access: docs.northstar.example",
    });
    expect(
      screen.getByRole("button", {
        name: "Resume access: api.northstar.example",
      }),
    ).toBeVisible();

    fireEvent.click(docsResetBtn);
    fireEvent.click(docsResetBtn);
    await waitFor(() => {
      expect(resetTargets).toEqual(["docs.northstar.example"]);
    });

    activeAlerts = activeAlerts.filter(
      (alert) => alert.target !== "docs.northstar.example",
    );
    await act(async () => {
      resolveReset({
        circuit_breaker_alerts: activeAlerts,
        circuit_breaker_targets: [],
        cleared: 1,
        target: "docs.northstar.example",
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("breaker-alert-docs.northstar.example"),
      ).not.toBeInTheDocument();
    });

    // P3-03: 503 on breaker reset must NOT render dry-run evaluation copy.
    shouldFailNextReset = true;
    fireEvent.click(screen.getByTestId("breaker-reset-api.northstar.example"));
    const errorEl = await screen.findByTestId("breaker-reset-error");
    expect(errorEl).toHaveTextContent(autoreviewMessages.errorGeneric.source);
    expect(errorEl.textContent).not.toContain("dry-run");
  });

  it("hoists banner above collapsed advanced tools in Engineering Mode, expands via real summary click, and refreshes on header Refresh (P3-06)", async () => {
    const harness = createHarness({ mode: "expert" });
    let autoreviewGetCount = 0;
    let activeAlerts = [
      makeBreakerAlert("docs.northstar.example"),
      makeBreakerAlert("api.northstar.example", {
        kind: "transient_halt",
        last_status_code: 503,
        reason: "transient_limit",
      }),
    ];

    harness.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) => {
        autoreviewGetCount += 1;
        return makeAutoreviewOverview(params.computerId!, activeAlerts);
      },
    );
    harness.runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
      ({ body }) => {
        const target = (body as { target?: string } | undefined)?.target ?? "";
        activeAlerts = activeAlerts.filter((a) => a.target !== target);
        return {
          circuit_breaker_alerts: activeAlerts,
          circuit_breaker_targets: [],
          cleared: 1,
          target,
        };
      },
    );

    render(<harness.Wrapper />);

    const banner = await screen.findByTestId("outbound-breaker-alert-banner");
    const details = await screen.findByTestId<HTMLDetailsElement>(
      "privacy-advanced-tools",
    );
    expect(details.open).toBe(false);
    expect(banner.closest("details")).toBeNull();
    expect(
      Boolean(
        banner.compareDocumentPosition(details) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(screen.getAllByTestId("outbound-breaker-alert-banner")).toHaveLength(
      1,
    );
    expect(autoreviewGetCount).toBe(1);

    // Real <summary> click toggles <details> without manually mutating details.open.
    fireEvent.click(details.querySelector("summary")!);
    expect(
      await screen.findByTestId("autoreview-save-config-button"),
    ).toBeVisible();
    expect(screen.getAllByTestId("outbound-breaker-alert-banner")).toHaveLength(
      1,
    );
    expect(autoreviewGetCount).toBe(1);

    // Clicking page header Refresh invalidates and refetches Auto-review.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(autoreviewGetCount).toBe(2);
    });
  });

  it("keeps hoisted breaker banner visible and resumable even when Privacy Router overview fails initially or on refetch (P1-01)", async () => {
    for (const mode of ["simple", "expert"] as const) {
      let failPrivacy = true;
      let activeAlerts = [makeBreakerAlert("docs.northstar.example")];
      const basePrivacy = makePrivacyOverview("comp-a");
      const privacyClient: PrivacyRouterClient = {
        getOverview: vi.fn().mockImplementation(async () => {
          if (failPrivacy) {
            throw new Error("Privacy Router daemon unreachable");
          }
          return basePrivacy;
        }),
        purgeSessionVault: vi.fn().mockResolvedValue(undefined),
        setReferenceModel: vi.fn().mockResolvedValue(basePrivacy.savings),
        submitDecision: vi.fn().mockResolvedValue(undefined),
        updateGlossary: vi.fn().mockResolvedValue(basePrivacy.glossary),
        updatePrivacyPolicy: vi.fn().mockResolvedValue(basePrivacy.policy),
      };

      const harness = createHarness({ mode, privacyClient });
      harness.runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
        ({ params }) =>
          makeAutoreviewOverview(params.computerId!, activeAlerts),
      );
      harness.runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
        ({ body }) => {
          const target =
            (body as { target?: string } | undefined)?.target ?? "";
          activeAlerts = activeAlerts.filter((a) => a.target !== target);
          return {
            circuit_breaker_alerts: activeAlerts,
            circuit_breaker_targets: [],
            cleared: 1,
            target,
          };
        },
      );

      render(<harness.Wrapper />);

      // Initial Privacy Router failure STILL renders hoisted breaker alerts.
      expect(
        await screen.findByText("Privacy Router daemon unreachable"),
      ).toBeVisible();
      expect(
        await screen.findByTestId("outbound-breaker-alert-banner"),
      ).toBeVisible();
      expect(
        screen.getByTestId("breaker-alert-docs.northstar.example"),
      ).toBeVisible();

      // Recover Privacy Router, then fail it on Refresh -> banner stays mounted and actionable.
      failPrivacy = false;
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByText("Northstar")).toBeVisible();
      failPrivacy = true;
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      expect(
        await screen.findByText("Privacy Router daemon unreachable"),
      ).toBeVisible();
      expect(
        screen.getByTestId("breaker-alert-docs.northstar.example"),
      ).toBeVisible();

      // Manual resume works even while Privacy Router overview is in error state.
      fireEvent.click(
        screen.getByTestId("breaker-reset-docs.northstar.example"),
      );
      await waitFor(() => {
        expect(
          screen.queryByTestId("outbound-breaker-alert-banner"),
        ).not.toBeInTheDocument();
      });
      cleanup();
    }
  });

  it("surfaces localized Auto-review load and background-refetch errors with Retry in Everyday Mode while preserving cached alerts (P2-01)", async () => {
    const harness = createHarness({ mode: "simple" });
    let phase: "initial_fail" | "loaded" | "refetch_fail" = "initial_fail";

    harness.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) => {
        if (phase === "initial_fail") {
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Gateway unavailable",
          );
        }
        if (phase === "refetch_fail") {
          return teamHubErrorResponse(
            503,
            "LOCAL_COMPUTER_OFFLINE",
            "Computer offline",
          );
        }
        return makeAutoreviewOverview(params.computerId!, [
          makeBreakerAlert("docs.northstar.example"),
        ]);
      },
    );

    render(<harness.Wrapper />);

    // Initial GET failure surfaces inline error + Retry (never silent empty state, never dry-run text).
    const initialErr = await screen.findByTestId("outbound-breaker-load-error");
    expect(initialErr).toHaveTextContent(autoreviewMessages.loadFailed.source);
    expect(initialErr.textContent).not.toContain("dry-run");
    expect(
      screen.queryByTestId("outbound-breaker-alert-banner"),
    ).not.toBeInTheDocument();

    // Retry loads alerts cleanly.
    phase = "loaded";
    fireEvent.click(screen.getByTestId("outbound-breaker-retry-button"));
    expect(
      await screen.findByTestId("outbound-breaker-alert-banner"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("outbound-breaker-load-error"),
    ).not.toBeInTheDocument();

    // Background refetch failure preserves cached banner AND displays stale-refresh error + Retry.
    phase = "refetch_fail";
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const refetchErr = await screen.findByTestId("outbound-breaker-load-error");
    expect(refetchErr).toHaveTextContent(
      autoreviewMessages.errorComputerOffline.source,
    );
    expect(screen.getByTestId("outbound-breaker-alert-banner")).toBeVisible();
    expect(
      screen.getByTestId("breaker-alert-docs.northstar.example"),
    ).toBeVisible();

    // Retrying clears the refresh error cleanly.
    phase = "loaded";
    fireEvent.click(screen.getByTestId("outbound-breaker-retry-button"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("outbound-breaker-load-error"),
      ).not.toBeInTheDocument();
    });
  });

  it("renders zero banners after Auto-review settles with empty alerts and never calls Auto-review for synthetic injected computerId (P3-01, P3-06)", async () => {
    for (const mode of ["simple", "expert"] as const) {
      let getCount = 0;
      const harness = createHarness({ mode });
      harness.runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
        ({ params }) => {
          getCount += 1;
          return makeAutoreviewOverview(params.computerId!, []);
        },
      );

      render(<harness.Wrapper />);
      const autoreviewKey = autoreviewOverviewQueryKey(
        "tenant-northstar",
        "comp-a",
        getAutoreviewSourceId(harness.runtime.client),
      );
      await waitFor(() => {
        const state = harness.queryClient.getQueryState(autoreviewKey);
        expect(state?.status).toBe("success");
        expect(state?.fetchStatus).toBe("idle");
      });
      expect(getCount).toBe(1);
      expect(
        harness.queryClient.getQueryData<AutoReviewOverviewResponse>(
          autoreviewKey,
        )?.circuit_breaker_alerts,
      ).toEqual([]);
      expect(await screen.findByText("Northstar")).toBeVisible();
      expect(
        screen.queryByTestId("outbound-breaker-alert-banner"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("outbound-breaker-load-error"),
      ).not.toBeInTheDocument();
      cleanup();
    }

    // P3-01: Injected PrivacyRouterClient without real computerId must NOT call Auto-review with "injected".
    const runtime = createTestTeamHubRuntime();
    runtime.server.allowUnhandledRoutes();
    let autoreviewGets = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      () => {
        autoreviewGets += 1;
        return makeAutoreviewOverview("injected", [
          makeBreakerAlert("should-not-load.example"),
        ]);
      },
    );
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={qc}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={makeInterfaceContextValue("simple")}
            >
              <MemoryRouter
                initialEntries={["/t/tenant-northstar/settings/privacy-router"]}
              >
                <Routes>
                  <Route
                    element={
                      <PrivacyRouterPage
                        client={makePrivacyClient("injected")}
                        tenantId="tenant-northstar"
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
    expect(await screen.findByText("Northstar")).toBeVisible();
    expect(autoreviewGets).toBe(0);
    expect(
      screen.queryByTestId("outbound-breaker-alert-banner"),
    ).not.toBeInTheDocument();
  });

  it("enforces strict boolean can_manual_reset, rejects '*' wildcards, validates enums before dedup, and prioritizes valid halts (P2-07, P2-08)", async () => {
    const validDenial = makeBreakerAlert("docs.northstar.example");
    const sanitized = sanitizeAutoReviewBreakerAlerts([
      null,
      undefined,
      {},
      [],
      "corrupt",
      { target: " * ", state: "halted", can_manual_reset: true },
      { target: "*", kind: "explicit_denial", can_manual_reset: true },
      // Bogus state must be dropped BEFORE dedup so it never shadows validDenial.
      {
        source: "local_daemon",
        target: "docs.northstar.example",
        state: "bogus",
      },
      // Cooldown must be replaced by higher-priority explicit_denial for same (source, target).
      {
        can_manual_reset: false,
        cooldown_until: "2026-12-31T13:00:00Z",
        kind: "rate_limit_cooldown",
        reason: "upstream_rate_limited",
        source: "local_daemon",
        state: "cooldown",
        target: "docs.northstar.example",
      },
      validDenial,
      // Non-boolean can_manual_reset ("false") must fail closed to false.
      {
        can_manual_reset: "false",
        kind: "transient_halt",
        manual_resume_required: true,
        reason: "transient_limit",
        source: "local_daemon",
        state: "halted",
        target: "string-false.northstar.example",
      },
      // Raw non-string kind/state must not survive spread.
      {
        can_manual_reset: true,
        kind: { evil: true },
        manual_resume_required: true,
        source: "local_daemon",
        state: 42,
        target: "normalized.northstar.example",
      },
    ]);

    expect(sanitized.map((a) => a.target)).toEqual([
      "docs.northstar.example",
      "string-false.northstar.example",
      "normalized.northstar.example",
    ]);
    expect(sanitized[0]?.kind).toBe("explicit_denial");
    expect(sanitized[0]?.can_manual_reset).toBe(true);
    expect(sanitized[1]?.can_manual_reset).toBe(false);
    expect(sanitized[2]?.kind).toBeUndefined();
    expect(sanitized[2]?.state).toBeUndefined();

    // Direct client call also rejects wildcard "*" target.
    const runtime = createTestTeamHubRuntime();
    const apiClient = createAutoReviewClient(
      runtime.client,
      "tenant-1",
      "comp-a",
    );
    await expect(apiClient.resetBreaker(" * ")).rejects.toThrow(
      /Invalid circuit breaker target/,
    );

    // Banner never renders a reset button for can_manual_reset: "false".
    const onResetTarget = vi.fn();
    render(
      <OutboundBreakerAlertBanner
        alerts={sanitized}
        isResetting={false}
        onResetAll={vi.fn()}
        onResetTarget={onResetTarget}
      />,
    );
    expect(
      screen.getByTestId("breaker-reset-docs.northstar.example"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("breaker-reset-string-false.northstar.example"),
    ).not.toBeInTheDocument();
  });

  it("preserves unsaved rate-limit config drafts when hoisted breaker alerts refresh (P2-09)", async () => {
    const harness = createHarness({ mode: "expert" });
    let activeAlerts = [makeBreakerAlert("docs.northstar.example")];

    harness.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) => makeAutoreviewOverview(params.computerId!, activeAlerts),
    );
    harness.runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
      ({ body }) => {
        const target = (body as { target?: string } | undefined)?.target ?? "";
        activeAlerts = activeAlerts.filter((a) => a.target !== target);
        return {
          circuit_breaker_alerts: activeAlerts,
          circuit_breaker_targets: [],
          cleared: 1,
          target,
        };
      },
    );

    render(<harness.Wrapper />);
    const details = await screen.findByTestId<HTMLDetailsElement>(
      "privacy-advanced-tools",
    );
    fireEvent.click(details.querySelector("summary")!);

    const rpmInput = await screen.findByLabelText("Max requests / minute");
    const rphInput = screen.getByLabelText("Max requests / hour");
    const consecInput = screen.getByLabelText(
      "Consecutive 429/403 trip threshold",
    );

    fireEvent.change(rpmInput, { target: { value: "42" } });
    fireEvent.change(rphInput, { target: { value: "250" } });
    fireEvent.change(consecInput, { target: { value: "7" } });

    // Resuming an alert updates the shared overview query cache; drafts must stay intact.
    fireEvent.click(screen.getByTestId("breaker-reset-docs.northstar.example"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("outbound-breaker-alert-banner"),
      ).not.toBeInTheDocument();
    });

    expect(rpmInput).toHaveValue(42);
    expect(rphInput).toHaveValue(250);
    expect(consecInput).toHaveValue(7);
  });

  it("handles retry_after_until '0' fallback to cooldown_until, stops 1s timer on expiry, and deduplicates multi-source UI rows/batch button (P3-04, P3-05)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T12:00:00Z"));
    try {
      const cooldownWithBadRetry = makeBreakerAlert("rate.northstar.example", {
        can_manual_reset: false,
        cooldown_until: "2026-12-31T12:00:02Z",
        kind: "rate_limit_cooldown",
        manual_resume_required: false,
        reason: "upstream_rate_limited",
        retry_after_until: "0",
        state: "cooldown",
      });

      const view = render(
        <OutboundBreakerAlertBanner
          alerts={[cooldownWithBadRetry]}
          isResetting={false}
          onResetAll={vi.fn()}
          onResetTarget={vi.fn()}
        />,
      );
      expect(
        screen.getByTestId("breaker-alert-rate.northstar.example"),
      ).toHaveTextContent("2s");
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(
        screen.getByTestId("breaker-alert-rate.northstar.example"),
      ).toHaveTextContent("We will check again when the site is ready.");
      expect(vi.getTimerCount()).toBe(0);

      // Multi-source same target: unique testids & aria-labels, and NO "Resume all access" for 1 distinct target.
      view.rerender(
        <OutboundBreakerAlertBanner
          alerts={[
            makeBreakerAlert("shared.northstar.example", {
              source: "local_daemon",
            }),
            makeBreakerAlert("shared.northstar.example", {
              source: "teamhub",
            }),
          ]}
          isResetting={false}
          onResetAll={vi.fn()}
          onResetTarget={vi.fn()}
        />,
      );
      expect(
        screen.queryByTestId("breaker-reset-all-button"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId(
          "breaker-alert-src/local_daemon/shared.northstar.example",
        ),
      ).toBeVisible();
      expect(
        screen.getByTestId(
          "breaker-alert-src/teamhub/shared.northstar.example",
        ),
      ).toBeVisible();
      expect(
        screen.getByRole("button", {
          name: "Resume access: shared.northstar.example (local_daemon)",
        }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", {
          name: "Resume access: shared.northstar.example (teamhub)",
        }),
      ).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports standalone injected AutoreviewConsoleSection with empty computerId, verifies loaded console body when banner is suppressed, omits 'below' offline copy, and skips notice when cleared === 0 (P3-01, P3-03, P3-06)", async () => {
    const overview = makeAutoreviewOverview(
      "",
      [makeBreakerAlert("standalone.northstar.example")],
      { online: false },
    );
    const client: AutoReviewClient = {
      deleteRule: vi.fn(),
      evaluateDryRun: vi.fn(),
      getOverview: vi.fn().mockResolvedValue(overview),
      resetBreaker: vi.fn().mockResolvedValue({
        circuit_breaker_alerts: [
          makeBreakerAlert("standalone.northstar.example"),
        ],
        circuit_breaker_targets: [],
        cleared: 0,
        target: "standalone.northstar.example",
      }),
      revokeAutonomy: vi.fn(),
      updateConfig: vi.fn(),
      upsertRule: vi.fn(),
    };

    const qcDefault = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={qcDefault}>
          <AutoreviewConsoleSection
            client={client}
            computerId=""
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      await screen.findByTestId("autoreview-save-config-button"),
    ).toBeVisible();
    expect(screen.getByTestId("outbound-breaker-alert-banner")).toBeVisible();
    expect(
      screen.getByText(autoreviewMessages.computerOfflineHint.source),
    ).toBeVisible();
    expect(autoreviewMessages.computerOfflineHint.source).not.toContain(
      "below",
    );

    // P3-03: cleared === 0 must not emit success restored notice.
    fireEvent.click(
      screen.getByTestId("breaker-reset-standalone.northstar.example"),
    );
    await waitFor(() => {
      expect(client.resetBreaker).toHaveBeenCalledWith(
        "standalone.northstar.example",
      );
    });
    expect(
      screen.queryByText(/Restored outbound access/),
    ).not.toBeInTheDocument();
    cleanup();

    // P3-06: verify loaded console body (not error section) when showBreakerAlerts is false.
    const qcSuppressed = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={qcSuppressed}>
          <AutoreviewConsoleSection
            client={client}
            computerId=""
            showBreakerAlerts={false}
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );
    const consoleSection = await screen.findByTestId(
      "autoreview-console-section",
    );
    expect(
      within(consoleSection).getByTestId("autoreview-save-config-button"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("outbound-breaker-alert-banner"),
    ).not.toBeInTheDocument();
  });
});
