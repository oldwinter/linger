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
import { StrictMode, useEffect, useLayoutEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AutoReviewBreakerAlert,
  AutoReviewBreakerResetResponse,
  AutoReviewClient,
  AutoReviewOverviewResponse,
} from "@/features/autoreview/api";
import { AutoreviewConsoleSection } from "@/features/autoreview/autoreview-console-section";
import { OutboundBreakerAlertHost } from "@/features/autoreview/outbound-breaker-alert-host";
import {
  autoreviewOverviewQueryKey,
  getAutoreviewSourceId,
  useResetOutboundBreaker,
} from "@/features/autoreview/queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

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

function makeOverview(
  computerId: string,
  alerts: AutoReviewBreakerAlert[],
  rpm = 15,
): AutoReviewOverviewResponse {
  return {
    autonomy_categories: [],
    circuit_breaker_alerts: alerts,
    circuit_breaker_targets: [],
    computer_id: computerId,
    config: {
      circuit_breaker: {
        base_cooldown_seconds: 900,
        consecutive_error_threshold: 3,
        enabled: true,
        max_cooldown_seconds: 7200,
        max_requests_per_hour: 80,
        max_requests_per_minute: rpm,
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

function makeMockClient(
  overrides: Partial<AutoReviewClient> = {},
): AutoReviewClient {
  return {
    deleteRule: vi.fn(),
    evaluateDryRun: vi.fn(),
    getOverview: vi.fn(),
    resetBreaker: vi.fn(),
    revokeAutonomy: vi.fn(),
    updateConfig: vi.fn(),
    upsertRule: vi.fn(),
    ...overrides,
  };
}

describe("OutboundBreakerAlert concurrency & cache isolation (P2-02..P2-06, P3-02, P3-07)", () => {
  it("synchronizes pending state and errors across dual mounted consumers and comp-a -> comp-b -> comp-a remounts (P2-02)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.allowUnhandledRoutes();
    const alertsByComp: Record<string, AutoReviewBreakerAlert[]> = {
      "comp-a": [makeAlert("alpha.northstar.example")],
      "comp-b": [makeAlert("beta.northstar.example")],
    };
    const deferredByComp = new Map<string, (resp: Response) => void>();
    const resetCalls: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) =>
        makeOverview(
          params.computerId!,
          alertsByComp[params.computerId!] ?? [],
        ),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
      ({ body, params }) => {
        const target = (body as { target?: string } | undefined)?.target ?? "";
        resetCalls.push(`${params.computerId}:${target}`);
        return new Promise<Response>((resolve) => {
          deferredByComp.set(params.computerId!, resolve);
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function DualView({ computerId }: { readonly computerId: string }) {
      return (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <div data-testid="host-slot">
                <OutboundBreakerAlertHost
                  computerId={computerId}
                  tenantId="tenant-1"
                />
              </div>
              <div data-testid="console-slot">
                <AutoreviewConsoleSection
                  computerId={computerId}
                  tenantId="tenant-1"
                />
              </div>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>
      );
    }

    const view = render(<DualView computerId="comp-a" />);
    const hostSlot = screen.getByTestId("host-slot");
    const consoleSlot = screen.getByTestId("console-slot");

    const hostBtn = await within(hostSlot).findByTestId(
      "breaker-reset-alpha.northstar.example",
    );
    const consoleBtn = await within(consoleSlot).findByTestId(
      "breaker-reset-alpha.northstar.example",
    );

    // Click on host disables BOTH host and console synchronously via shared store.
    fireEvent.click(hostBtn);
    expect(hostBtn).toBeDisabled();
    expect(consoleBtn).toBeDisabled();
    await waitFor(() => {
      expect(resetCalls).toEqual(["comp-a:alpha.northstar.example"]);
    });

    // Switch comp-a -> comp-b while comp-a POST is in flight: comp-b button stays enabled.
    view.rerender(<DualView computerId="comp-b" />);
    const betaBtn = await within(hostSlot).findByTestId(
      "breaker-reset-beta.northstar.example",
    );
    expect(betaBtn).not.toBeDisabled();

    // Switch back to comp-a while comp-a POST is STILL in flight: remounted buttons stay disabled!
    view.rerender(<DualView computerId="comp-a" />);
    const remountedHostBtn = await within(hostSlot).findByTestId(
      "breaker-reset-alpha.northstar.example",
    );
    const remountedConsoleBtn = await within(consoleSlot).findByTestId(
      "breaker-reset-alpha.northstar.example",
    );
    expect(remountedHostBtn).toBeDisabled();
    expect(remountedConsoleBtn).toBeDisabled();

    // Switch away to comp-b, fail comp-a's POST -> comp-b sees ZERO error.
    view.rerender(<DualView computerId="comp-b" />);
    await within(hostSlot).findByTestId("breaker-reset-beta.northstar.example");
    await act(async () => {
      deferredByComp.get("comp-a")?.(
        teamHubErrorResponse(403, "FORBIDDEN", "Denied on A"),
      );
    });
    expect(screen.queryByTestId("breaker-reset-error")).not.toBeInTheDocument();

    // Return to comp-a -> shared store surfaces the failure cleanly on BOTH consumers.
    view.rerender(<DualView computerId="comp-a" />);
    const hostErr = await within(hostSlot).findByTestId("breaker-reset-error");
    const consoleErr = await within(consoleSlot).findByTestId(
      "breaker-reset-error",
    );
    expect(hostErr).toHaveTextContent(/Only organization administrators/);
    expect(consoleErr).toHaveTextContent(/Only organization administrators/);
    expect(
      within(hostSlot).getByTestId("breaker-reset-alpha.northstar.example"),
    ).not.toBeDisabled();
  });

  it("cancels step-2 batch reset synchronously via useLayoutEffect before passive useEffect cleanup while preserving step-1 cache writeback (P2-03, R2-P3-08)", async () => {
    const resetCalls: string[] = [];
    const phaseEvents: string[] = [];
    let step1InFlight = false;
    let resolveStep1!: (res: AutoReviewBreakerResetResponse) => void;
    const clientA = makeMockClient({
      getOverview: vi
        .fn()
        .mockResolvedValue(
          makeOverview("comp-a", [
            makeAlert("first.northstar.example"),
            makeAlert("second.northstar.example"),
          ]),
        ),
      resetBreaker: vi.fn().mockImplementation((target?: string) => {
        resetCalls.push(target ?? "");
        return new Promise<AutoReviewBreakerResetResponse>((resolve) => {
          resolveStep1 = resolve;
        });
      }),
    });
    const clientB = makeMockClient({
      getOverview: vi.fn().mockResolvedValue(makeOverview("comp-b", [])),
      resetBreaker: vi.fn(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function PhaseProbe({ active }: { readonly active: "a" | "b" }) {
      useLayoutEffect(() => {
        return () => {
          if (active === "a" && step1InFlight) {
            phaseEvents.push("layout-cleanup");
            // Resolve step 1 right inside layout cleanup BEFORE passive effects run.
            resolveStep1({
              circuit_breaker_alerts: [makeAlert("second.northstar.example")],
              circuit_breaker_targets: [],
              cleared: 1,
              target: "first.northstar.example",
            });
          }
        };
      }, [active]);

      useEffect(() => {
        return () => {
          if (active === "a" && step1InFlight) {
            phaseEvents.push("passive-cleanup");
          }
        };
      }, [active]);

      return null;
    }

    function SwitchView({ active }: { readonly active: "a" | "b" }) {
      return (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <OutboundBreakerAlertHost
              client={active === "a" ? clientA : clientB}
              computerId={active === "a" ? "comp-a" : "comp-b"}
              tenantId="tenant-1"
            />
            <PhaseProbe active={active} />
          </QueryClientProvider>
        </StrictMode>
      );
    }

    const view = render(<SwitchView active="a" />);
    const resetAllBtn = await screen.findByTestId("breaker-reset-all-button");
    fireEvent.click(resetAllBtn);
    await waitFor(() => {
      expect(resetCalls).toEqual(["first.northstar.example"]);
    });

    step1InFlight = true;
    await act(async () => {
      view.rerender(<SwitchView active="b" />);
    });

    // Layout cleanup resolved step 1 strictly BEFORE passive cleanup ran,
    // and step 2 was STILL blocked because token cancellation ran in useLayoutEffect.
    expect(phaseEvents).toEqual(["layout-cleanup", "passive-cleanup"]);
    expect(resetCalls).toEqual(["first.northstar.example"]);

    // Step 1 ALREADY completed on the server, so comp-a's cache reflects the cleared first target.
    const cachedA = queryClient.getQueryData<AutoReviewOverviewResponse>(
      autoreviewOverviewQueryKey(
        "tenant-1",
        "comp-a",
        getAutoreviewSourceId(clientA),
      ),
    );
    expect(cachedA?.circuit_breaker_alerts.map((a) => a.target)).toEqual([
      "second.northstar.example",
    ]);
  });

  it("serializes conflicting single-target resets so earlier responses never overwrite later clears (P2-04a)", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const dispatched: string[] = [];
    const resolvers: Array<() => void> = [];
    const client = makeMockClient({
      getOverview: vi
        .fn()
        .mockResolvedValue(
          makeOverview("comp-a", [
            makeAlert("x.northstar.example"),
            makeAlert("y.northstar.example"),
          ]),
        ),
      resetBreaker: vi.fn().mockImplementation((target?: string) => {
        dispatched.push(target ?? "");
        return new Promise<AutoReviewBreakerResetResponse>((resolve) => {
          resolvers.push(() =>
            resolve({
              circuit_breaker_alerts:
                target === "x.northstar.example"
                  ? [makeAlert("y.northstar.example")]
                  : [],
              circuit_breaker_targets: [],
              cleared: 1,
              target: target ?? "",
            }),
          );
        });
      }),
    });

    const sourceId = getAutoreviewSourceId(client);
    const key = autoreviewOverviewQueryKey("tenant-1", "comp-a", sourceId);
    queryClient.setQueryData(
      key,
      makeOverview("comp-a", [
        makeAlert("x.northstar.example"),
        makeAlert("y.northstar.example"),
      ]),
    );

    let resetTargetFn!: (target: string) => void;
    function Harness() {
      const state = useResetOutboundBreaker({
        client,
        computerId: "comp-a",
        sourceId,
        tenantId: "tenant-1",
      });
      resetTargetFn = state.resetTarget;
      return <span data-testid="busy">{state.isResetting ? "yes" : "no"}</span>;
    }

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>
      </StrictMode>,
    );

    // Fire X and Y concurrently on the same scope -> serialized in FIFO order.
    act(() => {
      resetTargetFn("x.northstar.example");
      resetTargetFn("y.northstar.example");
    });

    await waitFor(() => {
      expect(dispatched).toEqual(["x.northstar.example"]);
    });

    await act(async () => {
      resolvers[0]!();
    });
    await waitFor(() => {
      expect(dispatched).toEqual([
        "x.northstar.example",
        "y.northstar.example",
      ]);
    });

    await act(async () => {
      resolvers[1]!();
    });
    await waitFor(() => {
      expect(screen.getByTestId("busy")).toHaveTextContent("no");
    });

    const finalCache =
      queryClient.getQueryData<AutoReviewOverviewResponse>(key);
    expect(finalCache?.circuit_breaker_alerts).toEqual([]);
  });

  it("aborts and ignores stale in-flight getOverview() responses that race with a reset (P2-04b)", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const signals: Array<AbortSignal | undefined> = [];
    let resolveSlowGet!: (val: AutoReviewOverviewResponse) => void;
    let slowGetSignal: AbortSignal | undefined;
    let blockNextGet = false;
    let blockedGetStarted = false;

    const client = makeMockClient({
      getOverview: vi.fn().mockImplementation((opts) => {
        signals.push(opts?.signal);
        if (blockNextGet) {
          blockNextGet = false;
          blockedGetStarted = true;
          slowGetSignal = opts?.signal;
          // Deliberately ignore AbortSignal to verify writeSeq barrier too.
          return new Promise<AutoReviewOverviewResponse>((resolve) => {
            resolveSlowGet = resolve;
          });
        }
        return Promise.resolve(
          makeOverview(
            "comp-a",
            blockedGetStarted ? [] : [makeAlert("stale.northstar.example")],
          ),
        );
      }),
      resetBreaker: vi.fn().mockResolvedValue({
        circuit_breaker_alerts: [],
        circuit_breaker_targets: [],
        cleared: 1,
        target: "stale.northstar.example",
      }),
    });

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <OutboundBreakerAlertHost
            client={client}
            computerId="comp-a"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      await screen.findByTestId("breaker-alert-stale.northstar.example"),
    ).toBeVisible();

    const key = autoreviewOverviewQueryKey(
      "tenant-1",
      "comp-a",
      getAutoreviewSourceId(client),
    );
    // Start a slow background GET that will return the stale alert.
    blockNextGet = true;
    const slowRefetch = queryClient.refetchQueries({
      exact: true,
      queryKey: key,
    });
    await waitFor(() => {
      expect(blockedGetStarted).toBe(true);
    });

    // Click reset while slow GET is still in flight -> aborts slow GET and clears cache.
    fireEvent.click(
      screen.getByTestId("breaker-reset-stale.northstar.example"),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("outbound-breaker-alert-banner"),
      ).not.toBeInTheDocument();
    });
    expect(slowGetSignal?.aborted).toBe(true);
    expect(signals.length).toBeGreaterThanOrEqual(2);

    // Even if the ignored slow GET #2 resolves later with the stale alert, it must NOT resurrect.
    await act(async () => {
      resolveSlowGet(
        makeOverview("comp-a", [makeAlert("stale.northstar.example")]),
      );
      await slowRefetch;
    });
    expect(
      screen.queryByTestId("outbound-breaker-alert-banner"),
    ).not.toBeInTheDocument();
  });

  it("prevents a delayed saveConfig PATCH from resurrecting alerts cleared by a newer reset (P2-04c, R2-P3-09)", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let resolveConfigPatch!: (val: AutoReviewOverviewResponse) => void;
    let activeAlerts = [makeAlert("docs.northstar.example")];
    let serverRpm = 15;

    const client = makeMockClient({
      getOverview: vi
        .fn()
        .mockImplementation(async () =>
          makeOverview("comp-a", activeAlerts, serverRpm),
        ),
      resetBreaker: vi.fn().mockImplementation(async () => {
        activeAlerts = [];
        return {
          circuit_breaker_alerts: [],
          circuit_breaker_targets: [],
          cleared: 1,
          target: "docs.northstar.example",
        };
      }),
      updateConfig: vi.fn().mockImplementation(
        () =>
          new Promise<AutoReviewOverviewResponse>((resolve) => {
            resolveConfigPatch = (val) => {
              serverRpm = val.config.circuit_breaker.max_requests_per_minute;
              resolve(val);
            };
          }),
      ),
    });

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <AutoreviewConsoleSection
            client={client}
            computerId="comp-a"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      await screen.findByTestId("breaker-alert-docs.northstar.example"),
    ).toBeVisible();
    const rpmInput = screen.getByLabelText("Max requests / minute");
    fireEvent.change(rpmInput, { target: { value: "30" } });

    // Start delayed config save BEFORE resuming the breaker alert.
    fireEvent.click(screen.getByTestId("autoreview-save-config-button"));
    await waitFor(() => {
      expect(client.updateConfig).toHaveBeenCalledTimes(1);
    });

    // Resume breaker alert while config PATCH is still in flight.
    fireEvent.click(screen.getByTestId("breaker-reset-docs.northstar.example"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("outbound-breaker-alert-banner"),
      ).not.toBeInTheDocument();
    });

    // Now delayed config PATCH resolves with stale alerts -> config updates to 30, alert stays cleared!
    await act(async () => {
      resolveConfigPatch(
        makeOverview("comp-a", [makeAlert("docs.northstar.example")], 30),
      );
    });

    const key = autoreviewOverviewQueryKey(
      "tenant-1",
      "comp-a",
      getAutoreviewSourceId(client),
    );
    await waitFor(() => {
      const cached = queryClient.getQueryData<AutoReviewOverviewResponse>(key);
      expect(cached?.config.circuit_breaker.max_requests_per_minute).toBe(30);
      expect(cached?.circuit_breaker_alerts).toEqual([]);
    });
    expect(screen.getByLabelText("Max requests / minute")).toHaveValue(30);
    expect(
      screen.queryByTestId("outbound-breaker-alert-banner"),
    ).not.toBeInTheDocument();
  });

  it("re-evaluates remaining batch targets against each step's authoritative alerts and skips newly ineligible targets (P2-05)", async () => {
    const resetCalls: string[] = [];
    const clientAuthoritative = makeMockClient({
      getOverview: vi
        .fn()
        .mockResolvedValue(
          makeOverview("comp-a", [
            makeAlert("one.northstar.example"),
            makeAlert("two.northstar.example"),
            makeAlert("three.northstar.example"),
          ]),
        ),
      resetBreaker: vi.fn().mockImplementation(async (target?: string) => {
        resetCalls.push(target ?? "");
        if (target === "one.northstar.example") {
          return {
            circuit_breaker_alerts: [
              // Target two transitioned to cooldown (ineligible for manual reset); target three remains halted.
              makeAlert("two.northstar.example", {
                can_manual_reset: false,
                kind: "rate_limit_cooldown",
                manual_resume_required: false,
                reason: "upstream_rate_limited",
                state: "cooldown",
              }),
              makeAlert("three.northstar.example"),
            ],
            circuit_breaker_targets: [],
            cleared: 1,
            target,
          };
        }
        return {
          circuit_breaker_alerts: [
            makeAlert("two.northstar.example", {
              can_manual_reset: false,
              kind: "rate_limit_cooldown",
              manual_resume_required: false,
              reason: "upstream_rate_limited",
              state: "cooldown",
            }),
          ],
          circuit_breaker_targets: [],
          cleared: 1,
          target: target ?? "",
        };
      }),
    });

    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={qc1}>
          <OutboundBreakerAlertHost
            client={clientAuthoritative}
            computerId="comp-a"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(await screen.findByTestId("breaker-reset-all-button"));
    await waitFor(() => {
      expect(resetCalls).toEqual([
        "one.northstar.example",
        "three.northstar.example",
      ]);
    });
    expect(resetCalls).not.toContain("two.northstar.example");
    cleanup();

    // When step 1 omits circuit_breaker_alerts (undefined), batch still continues remaining targets.
    const omittedCalls: string[] = [];
    const clientOmitted = makeMockClient({
      getOverview: vi
        .fn()
        .mockResolvedValue(
          makeOverview("comp-a", [
            makeAlert("one.northstar.example"),
            makeAlert("two.northstar.example"),
          ]),
        ),
      resetBreaker: vi.fn().mockImplementation(async (target?: string) => {
        omittedCalls.push(target ?? "");
        return {
          cleared: 1,
          target: target ?? "",
        };
      }),
    });
    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={qc2}>
          <OutboundBreakerAlertHost
            client={clientOmitted}
            computerId="comp-a"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );
    fireEvent.click(await screen.findByTestId("breaker-reset-all-button"));
    await waitFor(() => {
      expect(omittedCalls).toEqual([
        "one.northstar.example",
        "two.northstar.example",
      ]);
    });
  });

  it("isolates cache and locks across swapped clientOverride instances and delimiter-ambiguous scopes (P2-06, P3-02)", async () => {
    let rejectClientA!: (err: unknown) => void;
    const clientA = makeMockClient({
      getOverview: vi
        .fn()
        .mockResolvedValue(
          makeOverview("comp-shared", [
            makeAlert("client-a.northstar.example"),
          ]),
        ),
      resetBreaker: vi.fn().mockImplementation(
        () =>
          new Promise<AutoReviewBreakerResetResponse>((_resolve, reject) => {
            rejectClientA = reject;
          }),
      ),
    });
    const clientB = makeMockClient({
      getOverview: vi
        .fn()
        .mockResolvedValue(
          makeOverview("comp-shared", [
            makeAlert("client-b.northstar.example"),
          ]),
        ),
      resetBreaker: vi.fn().mockResolvedValue({
        circuit_breaker_alerts: [],
        circuit_breaker_targets: [],
        cleared: 1,
        target: "client-b.northstar.example",
      }),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <OutboundBreakerAlertHost
            client={clientA}
            computerId="comp-shared"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    const btnA = await screen.findByTestId(
      "breaker-reset-client-a.northstar.example",
    );
    fireEvent.click(btnA);
    expect(btnA).toBeDisabled();
    await waitFor(() => {
      expect(clientA.resetBreaker).toHaveBeenCalledTimes(1);
    });

    // Swap clientOverride for the SAME (tenantId, computerId) -> fresh cache & independent lock!
    view.rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <OutboundBreakerAlertHost
            client={clientB}
            computerId="comp-shared"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    const btnB = await screen.findByTestId(
      "breaker-reset-client-b.northstar.example",
    );
    expect(
      screen.queryByTestId("breaker-alert-client-a.northstar.example"),
    ).not.toBeInTheDocument();
    expect(btnB).not.toBeDisabled();

    await act(async () => {
      rejectClientA(
        new TeamHubError({ code: "FORBIDDEN", message: "Denied", status: 403 }),
      );
    });
    expect(screen.queryByTestId("breaker-reset-error")).not.toBeInTheDocument();

    // Delimiter-ambiguous scopes ("a:b", "c") vs ("a", "b:c") never collide.
    const runtime = createTestTeamHubRuntime();
    runtime.server.allowUnhandledRoutes();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      ({ params }) =>
        makeOverview(params.computerId!, [
          makeAlert(
            params.tenantId === "a:b"
              ? "scope-ab-c.example"
              : "scope-a-bc.example",
          ),
        ]),
    );
    const qcScopes = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    cleanup();
    render(
      <StrictMode>
        <QueryClientProvider client={qcScopes}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <OutboundBreakerAlertHost computerId="c" tenantId="a:b" />
            <OutboundBreakerAlertHost computerId="b:c" tenantId="a" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      await screen.findByTestId("breaker-alert-scope-ab-c.example"),
    ).toBeVisible();
    expect(
      await screen.findByTestId("breaker-alert-scope-a-bc.example"),
    ).toBeVisible();
  });
});
