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
});
