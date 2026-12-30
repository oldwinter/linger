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
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest } from "@/i18n/language";

import type {
  AutoReviewBreakerAlert,
  AutoReviewBreakerResetResponse,
  AutoReviewClient,
  AutoReviewOverviewResponse,
} from "./api";
import { AutoreviewConsoleSection } from "./autoreview-console-section";
import { autoreviewMessages } from "./autoreview.messages";
import {
  AUTOREVIEW_WRITE_TIMEOUT_MS,
  autoreviewOverviewQueryKey,
  getAutoreviewSourceId,
  useResetOutboundBreaker,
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
  rpm = 15,
  rph = 80,
  consec = 3,
): AutoReviewOverviewResponse {
  return {
    autonomy_categories: [],
    circuit_breaker_alerts: alerts,
    circuit_breaker_targets: [],
    computer_id: computerId,
    config: {
      circuit_breaker: {
        base_cooldown_seconds: 60,
        consecutive_error_threshold: consec,
        enabled: true,
        max_cooldown_seconds: 900,
        max_requests_per_hour: rph,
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

describe("Outbound breaker R3 revision ordering, queue revalidation, timeout, and draft preservation", () => {
  it("never resurrects cleared alerts, erases newer GET alerts, or seeds stale PATCH alerts on evicted cache (R2-P2-01)", async () => {
    const queryClient = makeQc();
    let activeAlerts = [
      makeAlert("x.northstar.example"),
      makeAlert("y.northstar.example"),
    ];
    let serverRpm = 15;
    let resolvePatch1!: (val: AutoReviewOverviewResponse) => void;
    let resolvePatch2!: (val: AutoReviewOverviewResponse) => void;
    let resolvePatch3!: (val: AutoReviewOverviewResponse) => void;

    const updateConfigMock = vi
      .fn<AutoReviewClient["updateConfig"]>()
      .mockImplementationOnce(
        () =>
          new Promise<AutoReviewOverviewResponse>((resolve) => {
            resolvePatch1 = (val) => {
              serverRpm = val.config.circuit_breaker.max_requests_per_minute;
              resolve(val);
            };
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AutoReviewOverviewResponse>((resolve) => {
            resolvePatch2 = (val) => {
              serverRpm = val.config.circuit_breaker.max_requests_per_minute;
              resolve(val);
            };
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AutoReviewOverviewResponse>((resolve) => {
            resolvePatch3 = (val) => {
              serverRpm = val.config.circuit_breaker.max_requests_per_minute;
              resolve(val);
            };
          }),
      );

    const client = makeClient({
      getOverview: vi
        .fn()
        .mockImplementation(async () =>
          makeOverview("comp-a", activeAlerts, serverRpm),
        ),
      resetBreaker: vi.fn().mockImplementation(async (target?: string) => {
        if (target === "x.northstar.example") {
          activeAlerts = [makeAlert("y.northstar.example")];
          return {
            circuit_breaker_alerts: activeAlerts,
            circuit_breaker_targets: [],
            cleared: 1,
            target,
          };
        }
        // Reset Y/Z omits circuit_breaker_alerts -> must drop stale [Y] snapshot!
        activeAlerts = [];
        return { cleared: 1, target: target ?? "" };
      }),
      updateConfig: updateConfigMock,
    });

    const key = autoreviewOverviewQueryKey(
      "tenant-1",
      "comp-a",
      getAutoreviewSourceId(client),
    );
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
      await screen.findByTestId("breaker-alert-x.northstar.example"),
    ).toBeVisible();
    fireEvent.change(screen.getByLabelText("Max requests / minute"), {
      target: { value: "30" },
    });
    fireEvent.click(screen.getByTestId("autoreview-save-config-button"));
    await waitFor(() => expect(updateConfigMock).toHaveBeenCalledTimes(1));

    // Reset X ([Y]), then Reset Y (omits alerts -> GET settles []).
    fireEvent.click(screen.getByTestId("breaker-reset-x.northstar.example"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("breaker-alert-x.northstar.example"),
      ).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId("breaker-reset-y.northstar.example"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("outbound-breaker-alert-banner"),
      ).not.toBeInTheDocument(),
    );

    // Delayed PATCH resolves with stale [X, Y] -> config updates to 30, alerts stay [].
    await act(async () => {
      resolvePatch1(
        makeOverview(
          "comp-a",
          [makeAlert("x.northstar.example"), makeAlert("y.northstar.example")],
          30,
        ),
      );
    });
    await waitFor(() => {
      const cached = queryClient.getQueryData<AutoReviewOverviewResponse>(key);
      expect(cached?.config.circuit_breaker.max_requests_per_minute).toBe(30);
      expect(cached?.circuit_breaker_alerts).toEqual([]);
    });

    // Newly fetched [Z] is preserved when a delayed PATCH resolves with [].
    fireEvent.change(screen.getByLabelText("Max requests / minute"), {
      target: { value: "45" },
    });
    fireEvent.click(screen.getByTestId("autoreview-save-config-button"));
    await waitFor(() => expect(updateConfigMock).toHaveBeenCalledTimes(2));

    activeAlerts = [makeAlert("z.northstar.example")];
    await queryClient.refetchQueries({ exact: true, queryKey: key });
    expect(
      await screen.findByTestId("breaker-alert-z.northstar.example"),
    ).toBeVisible();

    await act(async () => {
      resolvePatch2(makeOverview("comp-a", [], 45));
    });
    await waitFor(() => {
      const cached = queryClient.getQueryData<AutoReviewOverviewResponse>(key);
      expect(cached?.config.circuit_breaker.max_requests_per_minute).toBe(45);
      expect(cached?.circuit_breaker_alerts.map((a) => a.target)).toEqual([
        "z.northstar.example",
      ]);
    });

    // Evicted cache (!current) after a reset never seeds stale PATCH alerts.
    fireEvent.click(screen.getByTestId("autoreview-save-config-button"));
    await waitFor(() => expect(updateConfigMock).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByTestId("breaker-reset-z.northstar.example"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("outbound-breaker-alert-banner"),
      ).not.toBeInTheDocument(),
    );
    queryClient.setQueryData(key, undefined);
    await act(async () => {
      resolvePatch3(
        makeOverview("comp-a", [makeAlert("z.northstar.example")], 50),
      );
    });
    await waitFor(() => {
      const cached = queryClient.getQueryData<AutoReviewOverviewResponse>(key);
      expect(cached?.circuit_breaker_alerts).toEqual([]);
    });
  });

  it("orders config PATCH vs slow overview GET and shares configSaving lock across dual and remounted Consoles (R2-P2-02)", async () => {
    const queryClient = makeQc();
    let slowGetSignal: AbortSignal | undefined;
    let resolveSlowGet!: (val: AutoReviewOverviewResponse) => void;
    let blockNextGet = false;
    let slowGetStarted = false;
    let serverRpm = 15;
    let resolveSecondPatch!: (val: AutoReviewOverviewResponse) => void;

    const client = makeClient({
      getOverview: vi.fn().mockImplementation((opts) => {
        if (blockNextGet) {
          blockNextGet = false;
          slowGetStarted = true;
          slowGetSignal = opts?.signal;
          return new Promise<AutoReviewOverviewResponse>((resolve) => {
            resolveSlowGet = resolve;
          });
        }
        return Promise.resolve(makeOverview("comp-a", [], serverRpm));
      }),
      updateConfig: vi
        .fn()
        .mockImplementationOnce(async () => {
          serverRpm = 30;
          return makeOverview("comp-a", [], 30);
        })
        .mockImplementationOnce(
          () =>
            new Promise<AutoReviewOverviewResponse>((resolve) => {
              resolveSecondPatch = (val) => {
                serverRpm = val.config.circuit_breaker.max_requests_per_minute;
                resolve(val);
              };
            }),
        ),
    });

    const key = autoreviewOverviewQueryKey(
      "tenant-1",
      "comp-a",
      getAutoreviewSourceId(client),
    );
    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <div data-testid="console-1">
            <AutoreviewConsoleSection
              client={client}
              computerId="comp-a"
              tenantId="tenant-1"
            />
          </div>
          <div data-testid="console-2">
            <AutoreviewConsoleSection
              client={client}
              computerId="comp-a"
              tenantId="tenant-1"
            />
          </div>
        </QueryClientProvider>
      </StrictMode>,
    );

    const c1 = screen.getByTestId("console-1");
    const c2 = screen.getByTestId("console-2");
    await within(c1).findByTestId("autoreview-save-config-button");
    await within(c2).findByTestId("autoreview-save-config-button");

    // Slow GET (stale RPM 15) races with Save (RPM 30) -> RPM 30 must hold.
    blockNextGet = true;
    const slowRefetch = queryClient.refetchQueries({
      exact: true,
      queryKey: key,
    });
    await waitFor(() => expect(slowGetStarted).toBe(true));

    fireEvent.change(within(c1).getByLabelText("Max requests / minute"), {
      target: { value: "30" },
    });
    fireEvent.click(within(c1).getByTestId("autoreview-save-config-button"));
    await waitFor(() =>
      expect(
        queryClient.getQueryData<AutoReviewOverviewResponse>(key)?.config
          .circuit_breaker.max_requests_per_minute,
      ).toBe(30),
    );
    expect(slowGetSignal?.aborted).toBe(true);

    await act(async () => {
      resolveSlowGet(makeOverview("comp-a", [], 15));
      await slowRefetch;
    });
    expect(
      queryClient.getQueryData<AutoReviewOverviewResponse>(key)?.config
        .circuit_breaker.max_requests_per_minute,
    ).toBe(30);
    expect(within(c2).getByLabelText("Max requests / minute")).toHaveValue(30);

    // Dual Consoles & remount share single-flight configSaving lock.
    fireEvent.click(within(c1).getByTestId("autoreview-save-config-button"));
    expect(
      within(c1).getByTestId("autoreview-save-config-button"),
    ).toBeDisabled();
    expect(
      within(c2).getByTestId("autoreview-save-config-button"),
    ).toBeDisabled();
    fireEvent.click(within(c2).getByTestId("autoreview-save-config-button"));
    await waitFor(() => expect(client.updateConfig).toHaveBeenCalledTimes(2));

    view.rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <div data-testid="console-remount">
            <AutoreviewConsoleSection
              client={client}
              computerId="comp-a"
              tenantId="tenant-1"
            />
          </div>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      within(screen.getByTestId("console-remount")).getByTestId(
        "autoreview-save-config-button",
      ),
    ).toBeDisabled();

    await act(async () => {
      resolveSecondPatch(makeOverview("comp-a", [], 35));
    });
    await waitFor(() =>
      expect(
        within(screen.getByTestId("console-remount")).getByTestId(
          "autoreview-save-config-button",
        ),
      ).not.toBeDisabled(),
    );
    expect(client.updateConfig).toHaveBeenCalledTimes(2);
  });

  it("revalidates queued single resets against authoritative updates and aborts unqueued microtask resets on synchronous unmount (R2-P2-04)", async () => {
    const queryClient = makeQc();
    const dispatched: string[] = [];
    const resolvers = new Map<
      string,
      (res: AutoReviewBreakerResetResponse) => void
    >();
    const client = makeClient({
      resetBreaker: vi.fn().mockImplementation((target?: string) => {
        const keyTarget = target ?? "";
        dispatched.push(keyTarget);
        return new Promise<AutoReviewBreakerResetResponse>((resolve) => {
          resolvers.set(keyTarget, resolve);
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
        makeAlert("p.northstar.example"),
        makeAlert("q.northstar.example"),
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

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>
      </StrictMode>,
    );

    // (a) X downgrades Y to can_manual_reset: false -> queued Y is skipped!
    act(() => {
      resetTargetFn("x.northstar.example");
      resetTargetFn("y.northstar.example");
    });
    await waitFor(() => expect(dispatched).toEqual(["x.northstar.example"]));
    await act(async () => {
      resolvers.get("x.northstar.example")!({
        circuit_breaker_alerts: [
          makeAlert("y.northstar.example", { can_manual_reset: false }),
          makeAlert("p.northstar.example"),
          makeAlert("q.northstar.example"),
        ],
        circuit_breaker_targets: [],
        cleared: 1,
        target: "x.northstar.example",
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("busy")).toHaveTextContent("no"),
    );
    expect(dispatched).toEqual(["x.northstar.example"]);

    // (b) P omits circuit_breaker_alerts -> Q stays resumable in cache and MUST dispatch!
    act(() => {
      resetTargetFn("p.northstar.example");
      resetTargetFn("q.northstar.example");
    });
    await waitFor(() =>
      expect(dispatched).toEqual([
        "x.northstar.example",
        "p.northstar.example",
      ]),
    );
    await act(async () => {
      resolvers.get("p.northstar.example")!({
        cleared: 1,
        target: "p.northstar.example",
      } as unknown as AutoReviewBreakerResetResponse);
    });
    await waitFor(() =>
      expect(dispatched).toEqual([
        "x.northstar.example",
        "p.northstar.example",
        "q.northstar.example",
      ]),
    );
    await act(async () => {
      resolvers.get("q.northstar.example")!({
        circuit_breaker_alerts: [],
        circuit_breaker_targets: [],
        cleared: 1,
        target: "q.northstar.example",
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("busy")).toHaveTextContent("no"),
    );

    // (c) Unqueued single reset followed synchronously by unmount -> NEVER dispatches!
    act(() => {
      resetTargetFn("z.northstar.example");
      view.unmount();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatched).toEqual([
      "x.northstar.example",
      "p.northstar.example",
      "q.northstar.example",
    ]);
  });

  it("bounds never-settling resetBreaker and updateConfig Promises, aborts signals, unblocks queue, and ignores late settlements (R2-P2-05)", async () => {
    const queryClient = makeQc();
    let resetSignal1: AbortSignal | undefined;
    let resolveLateReset!: (val: AutoReviewBreakerResetResponse) => void;
    let resetAttempt = 0;

    let configSignal1: AbortSignal | undefined;
    let rejectLateConfig!: (err: unknown) => void;
    let configAttempt = 0;

    const client = makeClient({
      getOverview: vi
        .fn()
        .mockResolvedValue(
          makeOverview("comp-a", [makeAlert("hung.northstar.example")]),
        ),
      resetBreaker: (
        target?: string,
        opts?: { readonly signal?: AbortSignal },
      ) => {
        resetAttempt += 1;
        if (resetAttempt === 1) {
          resetSignal1 = opts?.signal;
          return new Promise<AutoReviewBreakerResetResponse>((resolve) => {
            resolveLateReset = resolve;
          });
        }
        return Promise.resolve({
          circuit_breaker_alerts: [],
          circuit_breaker_targets: [],
          cleared: 1,
          target: target ?? "",
        });
      },
      updateConfig: (_patch, opts?: { readonly signal?: AbortSignal }) => {
        configAttempt += 1;
        if (configAttempt === 1) {
          configSignal1 = opts?.signal;
          return new Promise<AutoReviewOverviewResponse>((_resolve, reject) => {
            rejectLateConfig = reject;
          });
        }
        return Promise.resolve(makeOverview("comp-a", [], 25));
      },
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
      await screen.findByTestId("breaker-reset-hung.northstar.example"),
    ).toBeVisible();

    vi.useFakeTimers();

    fireEvent.click(screen.getByTestId("breaker-reset-hung.northstar.example"));
    expect(
      screen.getByTestId("breaker-reset-hung.northstar.example"),
    ).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOREVIEW_WRITE_TIMEOUT_MS + 10);
    });
    expect(resetSignal1?.aborted).toBe(true);
    expect(screen.getByTestId("breaker-reset-error")).toHaveTextContent(
      autoreviewMessages.errorTimeout.source,
    );
    expect(
      screen.getByTestId("breaker-reset-hung.northstar.example"),
    ).not.toBeDisabled();

    await act(async () => {
      resolveLateReset({
        circuit_breaker_alerts: [makeAlert("hung.northstar.example")],
        circuit_breaker_targets: [],
        cleared: 0,
        target: "hung.northstar.example",
      });
      await vi.advanceTimersByTimeAsync(0);
    });

    fireEvent.click(screen.getByTestId("breaker-reset-hung.northstar.example"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(resetAttempt).toBe(2);

    fireEvent.click(screen.getByTestId("autoreview-save-config-button"));
    expect(screen.getByTestId("autoreview-save-config-button")).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOREVIEW_WRITE_TIMEOUT_MS + 10);
    });
    expect(configSignal1?.aborted).toBe(true);
    expect(
      screen.getByTestId("autoreview-save-config-button"),
    ).not.toBeDisabled();
    expect(
      screen.getByText(autoreviewMessages.errorTimeout.source),
    ).toBeVisible();

    await act(async () => {
      rejectLateConfig(new Error("late transport failure"));
      await vi.advanceTimersByTimeAsync(0);
    });
  });

  it("preserves user edits typed while saveConfig PATCH is in flight (R2-P2-06)", async () => {
    const queryClient = makeQc();
    let resolvePatch!: (val: AutoReviewOverviewResponse) => void;
    const client = makeClient({
      getOverview: vi
        .fn()
        .mockResolvedValue(makeOverview("comp-a", [], 15, 80, 3)),
      updateConfig: vi.fn().mockImplementation(
        () =>
          new Promise<AutoReviewOverviewResponse>((resolve) => {
            resolvePatch = resolve;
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

    const rpmInput = await screen.findByLabelText("Max requests / minute");
    const rphInput = screen.getByLabelText("Max requests / hour");
    const consecInput = screen.getByLabelText(
      "Consecutive 429/403 trip threshold",
    );

    fireEvent.change(rpmInput, { target: { value: "30" } });
    fireEvent.change(consecInput, { target: { value: "5" } });
    fireEvent.click(screen.getByTestId("autoreview-save-config-button"));
    await waitFor(() => expect(client.updateConfig).toHaveBeenCalledTimes(1));

    fireEvent.change(rpmInput, { target: { value: "40" } });
    fireEvent.change(rphInput, { target: { value: "120" } });

    await act(async () => {
      resolvePatch(makeOverview("comp-a", [], 30, 80, 5));
    });
    await waitFor(() =>
      expect(
        screen.getByText(autoreviewMessages.configSavedNotice.source),
      ).toBeVisible(),
    );
    expect(rpmInput).toHaveValue(40);
    expect(rphInput).toHaveValue(120);
    expect(consecInput).toHaveValue(5);
  });
});
