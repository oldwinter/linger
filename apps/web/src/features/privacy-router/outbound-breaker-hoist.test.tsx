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

import type {
  AutoReviewBreakerAlert,
  AutoReviewClient,
  AutoReviewOverviewResponse,
} from "@/features/autoreview/api";
import { AutoreviewConsoleSection } from "@/features/autoreview/autoreview-console-section";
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
  it("renders hoisted banner in Everyday Mode with manual resume double-click guard and inline error handling", async () => {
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
            403,
            "FORBIDDEN",
            "Only organization administrators can change this setting.",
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
    expect(
      within(banner).getByTestId("breaker-alert-docs.northstar.example"),
    ).toBeVisible();
    expect(
      within(banner).getByTestId("breaker-alert-api.northstar.example"),
    ).toBeVisible();

    // Synchronous double-click fires strictly one POST.
    const docsResetBtn = screen.getByTestId(
      "breaker-reset-docs.northstar.example",
    );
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
    expect(
      screen.getByTestId("breaker-alert-api.northstar.example"),
    ).toBeVisible();

    // Failed manual resume surfaces inline localized error cleanly.
    shouldFailNextReset = true;
    fireEvent.click(screen.getByTestId("breaker-reset-api.northstar.example"));
    const errorEl = await screen.findByTestId("breaker-reset-error");
    expect(errorEl).toHaveTextContent(
      "Only organization administrators can change this Auto-review setting.",
    );
    expect(resetTargets).toEqual([
      "docs.northstar.example",
      "api.northstar.example",
    ]);
  });

  it("hoists banner above collapsed advanced tools in Engineering Mode with zero duplicates and single GET fetch", async () => {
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
    const resetTargets: string[] = [];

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
        resetTargets.push(target);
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
    const details = screen.getByTestId<HTMLDetailsElement>(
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

    // Expanding advanced tools renders AutoreviewConsoleSection without duplicating banner or GET request.
    fireEvent.click(details.querySelector("summary")!);
    details.open = true;
    await screen.findByTestId("autoreview-console-section");
    expect(screen.getAllByTestId("outbound-breaker-alert-banner")).toHaveLength(
      1,
    );
    expect(autoreviewGetCount).toBe(1);

    // Resuming from the hoisted banner updates shared state cleanly.
    fireEvent.click(screen.getByTestId("breaker-reset-docs.northstar.example"));
    await waitFor(() => {
      expect(resetTargets).toEqual(["docs.northstar.example"]);
      expect(
        screen.queryByTestId("breaker-alert-docs.northstar.example"),
      ).not.toBeInTheDocument();
    });
  });

  it("renders zero banners when there are no active alerts or no selected computer", async () => {
    for (const mode of ["simple", "expert"] as const) {
      const harness = createHarness({ mode });
      harness.runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
        ({ params }) => makeAutoreviewOverview(params.computerId!, []),
      );

      render(<harness.Wrapper />);
      expect(await screen.findByText("Northstar")).toBeVisible();
      await waitFor(() => {
        expect(
          screen.queryByTestId("outbound-breaker-alert-banner"),
        ).not.toBeInTheDocument();
      });
      cleanup();
    }

    // No computer selected: no autoreview GET and no banner.
    const runtime = createTestTeamHubRuntime();
    runtime.server.allowUnhandledRoutes();
    let getCount = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      () => {
        getCount += 1;
        return makeAutoreviewOverview("comp-none", [
          makeBreakerAlert("never.example"),
        ]);
      },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={makeInterfaceContextValue("simple")}
            >
              <MemoryRouter
                initialEntries={["/t/tenant-northstar/settings/privacy-router"]}
              >
                <Routes>
                  <Route
                    element={<PrivacyRouterPage tenantId="tenant-northstar" />}
                    path="/t/:tenantId/settings/privacy-router"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(await screen.findByText(/No Local Computer/i)).toBeVisible();
    expect(
      screen.queryByTestId("outbound-breaker-alert-banner"),
    ).not.toBeInTheDocument();
    expect(getCount).toBe(0);
  });

  it("isolates stale alerts, in-flight resume errors, and duplicate POSTs across computer switches, tenant switches, and unmount", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.allowUnhandledRoutes();

    const alertsByScope: Record<string, AutoReviewBreakerAlert[]> = {
      "tenant-1:comp-a": [makeBreakerAlert("alpha.northstar.example")],
      "tenant-1:comp-b": [makeBreakerAlert("beta.northstar.example")],
      "tenant-2:comp-b": [makeBreakerAlert("gamma.northstar.example")],
    };

    const resetCalls: string[] = [];
    const deferredRejectors = new Map<string, (response: Response) => void>();

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) =>
        makeAutoreviewOverview(
          params.computerId!,
          alertsByScope[`${params.tenantId}:${params.computerId}`] ?? [],
        ),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
      ({ body, params }) => {
        const target = (body as { target?: string } | undefined)?.target ?? "";
        const key = `${params.tenantId}:${params.computerId}:${target}`;
        resetCalls.push(key);
        return new Promise<Response>((resolve) => {
          deferredRejectors.set(key, resolve);
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const privacyClient = makePrivacyClient("comp-a");

    function RenderTarget({
      computerId,
      tenantId,
    }: {
      readonly computerId: string;
      readonly tenantId: string;
    }) {
      return (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <InterfaceContext.Provider
                value={makeInterfaceContextValue("simple")}
              >
                <MemoryRouter
                  initialEntries={[
                    `/t/${tenantId}/settings/privacy-router?computer=${computerId}`,
                  ]}
                >
                  <Routes>
                    <Route
                      element={
                        <PrivacyRouterPage
                          client={privacyClient}
                          computerId={computerId}
                          tenantId={tenantId}
                        />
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

    const view = render(
      <RenderTarget computerId="comp-a" tenantId="tenant-1" />,
    );
    expect(
      await screen.findByTestId("breaker-alert-alpha.northstar.example"),
    ).toBeVisible();

    // Start in-flight resume on Computer A.
    fireEvent.click(
      screen.getByTestId("breaker-reset-alpha.northstar.example"),
    );
    await waitFor(() => {
      expect(resetCalls).toEqual(["tenant-1:comp-a:alpha.northstar.example"]);
    });

    // Switch to Computer B while Computer A's POST is still in flight.
    view.rerender(<RenderTarget computerId="comp-b" tenantId="tenant-1" />);
    expect(
      await screen.findByTestId("breaker-alert-beta.northstar.example"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("breaker-alert-alpha.northstar.example"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("breaker-reset-beta.northstar.example"),
    ).not.toBeDisabled();

    // Switch back to Computer A while Computer A's POST is still in flight: duplicate POST stays blocked.
    view.rerender(<RenderTarget computerId="comp-a" tenantId="tenant-1" />);
    expect(
      await screen.findByTestId("breaker-alert-alpha.northstar.example"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByTestId("breaker-reset-alpha.northstar.example"),
    );
    expect(resetCalls).toEqual(["tenant-1:comp-a:alpha.northstar.example"]);

    // Switch back to Computer B, then fail Computer A's stale POST -> ZERO error leak onto Computer B.
    view.rerender(<RenderTarget computerId="comp-b" tenantId="tenant-1" />);
    expect(
      await screen.findByTestId("breaker-alert-beta.northstar.example"),
    ).toBeVisible();

    await act(async () => {
      deferredRejectors.get("tenant-1:comp-a:alpha.northstar.example")?.(
        teamHubErrorResponse(403, "FORBIDDEN", "Denied on A"),
      );
    });
    expect(screen.queryByTestId("breaker-reset-error")).not.toBeInTheDocument();

    // Start resume on Tenant 1 / Computer B, then switch to Tenant 2 / Computer B.
    fireEvent.click(screen.getByTestId("breaker-reset-beta.northstar.example"));
    await waitFor(() => {
      expect(resetCalls).toEqual([
        "tenant-1:comp-a:alpha.northstar.example",
        "tenant-1:comp-b:beta.northstar.example",
      ]);
    });
    view.rerender(<RenderTarget computerId="comp-b" tenantId="tenant-2" />);
    expect(
      await screen.findByTestId("breaker-alert-gamma.northstar.example"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("breaker-alert-beta.northstar.example"),
    ).not.toBeInTheDocument();

    await act(async () => {
      deferredRejectors.get("tenant-1:comp-b:beta.northstar.example")?.(
        teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE", "Offline"),
      );
    });
    expect(screen.queryByTestId("breaker-reset-error")).not.toBeInTheDocument();

    // Start resume on Tenant 2 / Computer B and unmount mid-flight -> settles cleanly with no error.
    fireEvent.click(
      screen.getByTestId("breaker-reset-gamma.northstar.example"),
    );
    await waitFor(() => {
      expect(resetCalls).toHaveLength(3);
    });
    view.unmount();
    await act(async () => {
      deferredRejectors.get("tenant-2:comp-b:gamma.northstar.example")?.(
        teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE", "Offline"),
      );
    });
  });

  it("drops malformed, null, array, empty-target, and duplicate circuit_breaker_alerts without crashing", async () => {
    const harness = createHarness({ mode: "simple" });
    const validFirst = makeBreakerAlert("docs.northstar.example");
    const validSecond = {
      ...makeBreakerAlert("api.northstar.example", {
        kind: "transient_halt",
        last_status_code: 503,
        reason: "transient_limit",
      }),
      retry_after_until: { malformed: true },
      source: 99,
    };

    harness.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) =>
        makeAutoreviewOverview(params.computerId!, [
          null,
          undefined,
          {},
          [],
          "corrupt-entry",
          42,
          { target: "" },
          { target: "   " },
          { target: 123 },
          { target: "missing-metadata.example" },
          validFirst,
          { ...validFirst },
          validSecond,
        ]),
    );

    render(<harness.Wrapper />);

    const banner = await screen.findByTestId("outbound-breaker-alert-banner");
    expect(
      within(banner).getAllByTestId("breaker-alert-docs.northstar.example"),
    ).toHaveLength(1);
    expect(
      within(banner).getAllByTestId("breaker-alert-api.northstar.example"),
    ).toHaveLength(1);
    expect(
      within(banner).queryByTestId("breaker-alert-missing-metadata.example"),
    ).not.toBeInTheDocument();
  });

  it("cancels remaining batch resets when switching computers mid-batch", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.allowUnhandledRoutes();

    const resetTargets: string[] = [];
    let resolveFirst!: () => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) =>
        makeAutoreviewOverview(
          params.computerId!,
          params.computerId === "comp-a"
            ? [
                makeBreakerAlert("first.northstar.example"),
                makeBreakerAlert("second.northstar.example", {
                  kind: "transient_halt",
                  last_status_code: 503,
                  reason: "transient_limit",
                }),
                makeBreakerAlert("cooldown.northstar.example", {
                  can_manual_reset: false,
                  kind: "rate_limit_cooldown",
                  last_status_code: 429,
                  manual_resume_required: false,
                  reason: "upstream_rate_limited",
                  state: "cooldown",
                }),
              ]
            : [],
        ),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
      ({ body }) => {
        const target = (body as { target?: string } | undefined)?.target ?? "";
        resetTargets.push(target);
        return new Promise((resolve) => {
          resolveFirst = () =>
            resolve({
              circuit_breaker_alerts: [],
              circuit_breaker_targets: [],
              cleared: 1,
              target,
            });
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const privacyClient = makePrivacyClient("comp-a");

    function View({ computerId }: { readonly computerId: string }) {
      return (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <InterfaceContext.Provider
                value={makeInterfaceContextValue("simple")}
              >
                <MemoryRouter
                  initialEntries={[
                    `/t/tenant-1/settings/privacy-router?computer=${computerId}`,
                  ]}
                >
                  <Routes>
                    <Route
                      element={
                        <PrivacyRouterPage
                          client={privacyClient}
                          computerId={computerId}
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
        </StrictMode>
      );
    }

    const rendered = render(<View computerId="comp-a" />);
    const resetAllBtn = await screen.findByTestId("breaker-reset-all-button");
    fireEvent.click(resetAllBtn);
    fireEvent.click(resetAllBtn);
    await waitFor(() => {
      expect(resetTargets).toEqual(["first.northstar.example"]);
    });

    // Switch computers before target 1 settles; target 2 must never fire.
    rendered.rerender(<View computerId="comp-b" />);
    await act(async () => {
      resolveFirst();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("outbound-breaker-alert-banner"),
      ).not.toBeInTheDocument();
    });
    expect(resetTargets).toEqual(["first.northstar.example"]);
  });

  it("keeps standalone AutoreviewConsoleSection backward-compatible by default and suppresses banner when showBreakerAlerts is false", async () => {
    const overview = makeAutoreviewOverview("comp-standalone", [
      makeBreakerAlert("standalone.northstar.example"),
    ]);
    const client: AutoReviewClient = {
      deleteRule: vi.fn(),
      evaluateDryRun: vi.fn(),
      getOverview: vi.fn().mockResolvedValue(overview),
      resetBreaker: vi.fn().mockResolvedValue({
        circuit_breaker_alerts: [],
        circuit_breaker_targets: [],
        cleared: 1,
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
            computerId="comp-standalone"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      await screen.findByTestId("outbound-breaker-alert-banner"),
    ).toBeVisible();
    cleanup();

    const qcSuppressed = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={qcSuppressed}>
          <AutoreviewConsoleSection
            client={client}
            computerId="comp-standalone"
            showBreakerAlerts={false}
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      await screen.findByTestId("autoreview-console-section"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("outbound-breaker-alert-banner"),
    ).not.toBeInTheDocument();
  });
});
