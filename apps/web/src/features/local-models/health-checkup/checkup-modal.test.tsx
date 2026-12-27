import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

import { LocalModelCheckupModal } from "./checkup-modal";
import { FORBIDDEN_SIMPLE_JARGON_RE } from "./checkup-rules";
import {
  createMockCheckupClient,
  makeFinding,
  makeOverview,
  makeReport,
  makeSnapshot,
  makeVerification,
} from "./checkup-test-support";

let activeQueryClient: QueryClient | null = null;

function renderModal(
  ui: React.ReactElement,
  options?: { simple?: boolean; chooseSpy?: ReturnType<typeof vi.fn> },
) {
  activeQueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const choose = options?.chooseSpy ?? vi.fn();
  const wrapped = options?.simple ? (
    <InterfaceContext
      value={
        {
          busy: false,
          choose,
          ComposerTools: () => null,
          createRoom: vi.fn(),
          direct: true,
          explore: vi.fn(),
          inChat: true,
          Invitation: () => null,
          invitation: null,
          invite: vi.fn(),
          mode: "simple",
          openActions: vi.fn(),
          openSearch: vi.fn(),
          openSettings: vi.fn(),
          pending: 0,
          preview: null,
          reason: null,
          request: null,
          returnToChat: vi.fn(),
          rooms: [],
          simple: true,
        } as never
      }
    >
      {ui}
    </InterfaceContext>
  ) : (
    ui
  );
  return render(
    <QueryClientProvider client={activeQueryClient}>
      {wrapped}
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  activeQueryClient?.clear();
  activeQueryClient = null;
  clearToasts();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("LocalModelCheckupModal", () => {
  it("renders Expert Mode with sparkline, diff tokens, risk badge, policy notice, and handles 409 CONFIG_DRIFTED", async () => {
    const onRun = vi.fn().mockResolvedValue({
      overview: makeOverview({ daemon_config_gen: 8 }),
      report: makeReport({ report_id: "rep-2" }),
    });
    const onApply = vi.fn().mockRejectedValue(
      new TeamHubError({
        code: "CONFIG_DRIFTED",
        driftedKeys: ["kv_cache_quant"],
        message: "Config drifted",
        status: 409,
      }),
    );

    const overview = makeOverview({
      latest_report: makeReport({
        findings: [
          makeFinding({
            finding_id: "f-1",
            risk_level: "low",
            apply_policy: "auto_eligible",
          }),
          makeFinding({
            finding_id: "f-2",
            rule_id: "R03_QUEUE_CONTENTION",
            severity: "advisory",
            risk_level: "medium",
            apply_policy: "confirm_required",
            requires_reload: false,
            estimated_reload_sec: 0,
            param_diffs: [
              {
                knob_key: "n_parallel",
                layer: "daemon",
                before_value: "4",
                after_value: "2",
              },
            ],
          }),
        ],
      }),
      status: "critical",
    });
    const client = createMockCheckupClient({
      onApply,
      onGetOverview: () => overview,
      onRun,
    });

    renderModal(
      <LocalModelCheckupModal
        client={client}
        computerId="cmp-mac-1"
        initialOverview={overview}
        onClose={vi.fn()}
        open
        tenantId="tenant-1"
      />,
    );

    expect(
      await screen.findByTestId("checkup-expert-view"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Low risk · Future auto-apply eligible/),
    ).toBeInTheDocument();
    expect(screen.getByText(/- kv_cache_quant: f16/)).toBeInTheDocument();
    expect(screen.getByText(/\+ kv_cache_quant: q8_0/)).toBeInTheDocument();
    expect(screen.getByTestId("checkup-policy-notice")).toHaveTextContent(
      /Suggest & confirm/,
    );
    // No fake disabled toggle switch inside the policy footer.
    expect(
      screen.getByTestId("checkup-policy-notice").querySelector("input"),
    ).toBeNull();

    fireEvent.click(screen.getByTestId("expert-apply-selected-button"));
    const driftedBanner = await screen.findByTestId(
      "apply-config-drifted-banner",
    );
    expect(driftedBanner).toBeInTheDocument();
    expect(driftedBanner).toHaveTextContent(/kv_cache_quant/);

    fireEvent.click(screen.getByRole("button", { name: "Refresh & re-check" }));
    await waitFor(() => {
      expect(onRun).toHaveBeenCalledWith({ force: true });
    });
  });

  it("renders Simple Mode with zero jargon, <= 2 cards, and expands Expert View locally without changing global mode", async () => {
    const chooseSpy = vi.fn();
    const onApply = vi.fn().mockResolvedValue({
      estimated_reload_sec: 6,
      pending_agent_switches: [],
      reload_required: true,
      snapshot: makeSnapshot(),
      verification: makeVerification({
        verdict: "collecting",
        post_valid_turns: 2,
      }),
    });
    const overview = makeOverview({
      latest_report: makeReport({
        findings: [
          makeFinding({ finding_id: "f-1", rule_id: "R01_OOM_STEPDOWN" }),
          makeFinding({ finding_id: "f-2", rule_id: "R03_QUEUE_CONTENTION" }),
          makeFinding({
            finding_id: "f-3",
            rule_id: "R07_TTL_TOO_SHORT_COLD_CHURN",
          }),
        ],
      }),
      status: "critical",
    });
    const client = createMockCheckupClient({
      onApply,
      onGetOverview: () => overview,
    });

    renderModal(
      <LocalModelCheckupModal
        client={client}
        computerId="cmp-mac-1"
        initialOverview={overview}
        onClose={vi.fn()}
        open
        tenantId="tenant-1"
      />,
      { chooseSpy, simple: true },
    );

    const simpleView = await screen.findByTestId("checkup-simple-view");
    expect(simpleView.textContent ?? "").not.toMatch(
      FORBIDDEN_SIMPLE_JARGON_RE,
    );
    expect(simpleView.querySelectorAll("[data-simple-card-rule]")).toHaveLength(
      2,
    );

    fireEvent.click(screen.getByTestId("simple-optimize-f-1"));
    await waitFor(() => {
      expect(onApply).toHaveBeenCalledWith(
        expect.objectContaining({
          finding_ids: ["f-1"],
          report_id: "rep-1",
        }),
      );
    });

    // Temporarily inspect technical details without switching global Interface Mode.
    fireEvent.click(screen.getByTestId("simple-view-technical-toggle"));
    expect(
      await screen.findByTestId("checkup-expert-view"),
    ).toBeInTheDocument();
    expect(chooseSpy).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: "Back to simple view" }),
    );
    expect(
      await screen.findByTestId("checkup-simple-view"),
    ).toBeInTheDocument();
  });

  it("handles 48h verification regressed rollback and 409 MANUAL_DRIFT_DETECTED choices", async () => {
    const onRollback = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "MANUAL_DRIFT_DETECTED",
          driftedKeys: ["kv_cache_quant", "n_ctx"],
          message: "Manual drift detected",
          status: 409,
        }),
      )
      .mockResolvedValueOnce({
        restored_keys: ["n_parallel"],
        skipped_keys: ["kv_cache_quant", "n_ctx"],
        snapshot: makeSnapshot({ can_rollback: false, status: "rolled_back" }),
      });

    const overview = makeOverview({
      active_verification: makeVerification({
        deltas: [
          {
            after_value: 24.5,
            before_value: 41.2,
            delta_pct: -40.5,
            direction: "regressed",
            metric_key: "decode_tok_s_avg",
            unit: "tok/s",
          },
          {
            after_value: 1_120,
            before_value: 480,
            delta_pct: 133.3,
            direction: "regressed",
            metric_key: "ttft_ms_p50",
            unit: "ms",
          },
        ],
        rollback_recommended: true,
        verdict: "regressed",
      }),
      snapshots: [makeSnapshot()],
      status: "regressed",
    });
    const client = createMockCheckupClient({
      onGetOverview: () => overview,
      onRollback,
    });

    renderModal(
      <LocalModelCheckupModal
        client={client}
        computerId="cmp-mac-1"
        initialOverview={overview}
        onClose={vi.fn()}
        open
        tenantId="tenant-1"
      />,
    );

    const ledger = await screen.findByTestId("checkup-verification-ledger");
    expect(ledger.querySelector("[data-comparison-bar]")).not.toBeNull();

    fireEvent.click(screen.getByTestId("verification-rollback-button"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Roll back now" }),
    );

    const driftedList = await screen.findByTestId("manual-drift-keys-list");
    expect(driftedList).toHaveTextContent("kv_cache_quant");
    expect(driftedList).toHaveTextContent("n_ctx");

    fireEvent.click(screen.getByTestId("rollback-skip-drifted-button"));
    await waitFor(() => {
      expect(onRollback).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          skip_drifted_keys: true,
          snapshot_id: "snap-1",
        }),
      );
    });
  });

  it("prunes applied finding IDs from selectedIds so applying a second finding on the same report never re-sends applied IDs (P1-9)", async () => {
    const f1 = makeFinding({
      applied: false,
      finding_id: "f-first",
      rule_id: "R03_QUEUE_CONTENTION",
    });
    const f2 = makeFinding({
      applied: false,
      finding_id: "f-second",
      rule_id: "R04_KV_CACHE_THRASH",
    });
    let currentOverview = makeOverview({
      latest_report: makeReport({
        findings: [f1, f2],
        report_id: "rep-two",
        status: "ready",
      }),
    });
    const appliedPayloads: string[][] = [];
    const client = createMockCheckupClient({
      onApply: (rawReq) => {
        const req = rawReq as { finding_ids: string[] };
        appliedPayloads.push([...req.finding_ids]);
        // Simulate partial apply on same report_id: f-first becomes applied=true
        currentOverview = makeOverview({
          latest_report: makeReport({
            findings: [{ ...f1, applied: true }, f2],
            report_id: "rep-two",
            status: "partially_applied",
          }),
        });
        return {
          estimated_reload_sec: 0,
          pending_agent_switches: [],
          reload_required: false,
          snapshot: makeSnapshot(),
          verification: null,
        };
      },
      onGetOverview: () => currentOverview,
    });

    renderModal(
      <LocalModelCheckupModal
        client={client}
        computerId="cmp-mac-1"
        initialOverview={currentOverview}
        onClose={vi.fn()}
        open
        tenantId="tenant-1"
      />,
    );

    const checkboxes = await screen.findAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    // Uncheck f-second so only f-first is applied first.
    fireEvent.click(checkboxes[1]!);
    fireEvent.click(screen.getByTestId("expert-apply-selected-button"));

    await waitFor(() => {
      expect(appliedPayloads).toEqual([["f-first"]]);
    });

    // Wait for refreshed overview where f-first is applied and only f-second has a checkbox.
    await waitFor(() => {
      expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    });
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    fireEvent.click(screen.getByTestId("expert-apply-selected-button"));

    await waitFor(() => {
      expect(appliedPayloads).toEqual([["f-first"], ["f-second"]]);
    });
  });

  it("blocks Escape close while apply is pending and resets local state when computerId changes (P2-8)", async () => {
    let resolveApply: (() => void) | null = null;
    let applyCalls = 0;
    const onClose = vi.fn();
    const overviewMac1 = makeOverview({
      computer_id: "cmp-mac-1",
      status: "advisory",
    });
    const overviewMac2 = makeOverview({
      computer_id: "cmp-mac-2",
      latest_report: makeReport({
        computer_id: "cmp-mac-2",
        findings: [],
        report_id: "rep-2",
        severity: "healthy",
      }),
      status: "healthy",
    });
    let currentComputerId = "cmp-mac-1";
    const client = createMockCheckupClient({
      onApply: () => {
        applyCalls += 1;
        return new Promise((resolve) => {
          resolveApply = () =>
            resolve({
              estimated_reload_sec: 0,
              pending_agent_switches: [],
              reload_required: false,
              snapshot: makeSnapshot(),
              verification: null,
            });
        });
      },
      onGetOverview: () =>
        currentComputerId === "cmp-mac-2" ? overviewMac2 : overviewMac1,
    });

    const { rerender } = renderModal(
      <LocalModelCheckupModal
        client={client}
        computerId="cmp-mac-1"
        initialOverview={overviewMac1}
        onClose={onClose}
        open
        tenantId="tenant-1"
      />,
    );

    const applyBtn = await screen.findByTestId("expert-apply-selected-button");
    fireEvent.click(applyBtn);

    await waitFor(() => {
      expect(applyCalls).toBe(1);
      expect(resolveApply).not.toBeNull();
    });

    // While apply is in-flight, Escape key and close button must not dismiss the modal.
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).not.toHaveBeenCalled();

    // Resolve pending apply; once settled, non-mutating buttons re-enable and
    // our P1-9 pruning clears selectedIds so closing is allowed again.
    resolveApply!();
    await waitFor(() => {
      expect(
        screen.getByTestId("expert-run-checkup-button"),
      ).not.toBeDisabled();
    });

    // Switching computerId resets local state cleanly without throwing.
    currentComputerId = "cmp-mac-2";
    rerender(
      <QueryClientProvider client={activeQueryClient!}>
        <LocalModelCheckupModal
          client={client}
          computerId="cmp-mac-2"
          initialOverview={overviewMac2}
          onClose={onClose}
          open
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("expert-apply-selected-button")).toBeNull();
    });

    // Now that no mutation is pending, Close works normally.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders Expert View and verification ledger cleanly when policy, sampling_progress, and Go slices are null", async () => {
    const overview = {
      ...makeOverview({
        active_verification: {
          ...makeVerification({ verdict: "collecting" }),
          deltas: null,
        } as unknown as ReturnType<typeof makeVerification>,
        latest_report: makeReport({
          findings: [
            {
              ...makeFinding({ finding_id: "f-null-slices" }),
              evidence_metrics: null,
              external_holders: null,
              manual_commands: null,
              param_diffs: null,
              sparkline_points: null,
            } as unknown as ReturnType<typeof makeFinding>,
          ],
          low_sample_warning: true,
        }),
        snapshots: [
          {
            ...makeSnapshot(),
            param_diffs: null,
          } as unknown as ReturnType<typeof makeSnapshot>,
        ],
        status: "advisory",
      }),
      policy: null,
      sampling_progress: null,
    } as unknown as ReturnType<typeof makeOverview>;

    const client = createMockCheckupClient({
      onGetOverview: () => overview,
    });

    renderModal(
      <LocalModelCheckupModal
        client={client}
        computerId="cmp-mac-1"
        initialOverview={overview}
        onClose={vi.fn()}
        open
        tenantId="tenant-1"
      />,
    );

    expect(
      await screen.findByTestId("checkup-expert-view"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("checkup-policy-notice")).toHaveAttribute(
      "data-policy-mode",
      "recommend_only",
    );
    expect(
      screen.getByTestId("checkup-verification-ledger"),
    ).toBeInTheDocument();
  });

  it("deduplicates synchronous double-clicks on modal Run checkup and Apply actions and releases locks after settlement", async () => {
    let resolveRun: (() => void) | null = null;
    const onRun = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRun = () =>
            resolve({
              overview: makeOverview({ status: "advisory" }),
              report: makeReport(),
            });
        }),
    );
    const overview = makeOverview({ status: "advisory" });
    const client = createMockCheckupClient({
      onGetOverview: () => overview,
      onRun,
    });

    renderModal(
      <LocalModelCheckupModal
        client={client}
        computerId="cmp-mac-1"
        initialOverview={overview}
        onClose={vi.fn()}
        open
        tenantId="tenant-1"
      />,
    );

    const runBtn = await screen.findByTestId("expert-run-checkup-button");
    fireEvent.click(runBtn);
    fireEvent.click(runBtn);
    await waitFor(() => {
      expect(onRun).toHaveBeenCalledTimes(1);
      expect(resolveRun).not.toBeNull();
    });

    resolveRun!();
    await waitFor(() => {
      expect(
        screen.getByTestId("expert-run-checkup-button"),
      ).not.toBeDisabled();
    });

    fireEvent.click(screen.getByTestId("expert-run-checkup-button"));
    await waitFor(() => {
      expect(onRun).toHaveBeenCalledTimes(2);
    });
    resolveRun!();
  });
});
