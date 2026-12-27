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

import { LocalModelCheckupStrip } from "./checkup-strip";
import {
  createMockCheckupClient,
  makeFinding,
  makeOverview,
  makeReport,
  makeSnapshot,
  makeVerification,
} from "./checkup-test-support";

let activeQueryClient: QueryClient | null = null;

function renderWithQuery(ui: React.ReactElement) {
  activeQueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={activeQueryClient}>{ui}</QueryClientProvider>,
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

describe("LocalModelCheckupStrip", () => {
  it("hides completely for pure-cloud users, unsupported Daemons, and 404 legacy servers", async () => {
    const cloudClient = createMockCheckupClient({
      onGetOverview: () => makeOverview({ status: "hidden_cloud_only" }),
    });
    const first = renderWithQuery(
      <LocalModelCheckupStrip
        client={cloudClient}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );
    await waitFor(() => {
      expect(first.queryByTestId("local-model-checkup-strip")).toBeNull();
    });
    first.unmount();

    const unsupportedClient = createMockCheckupClient({
      onGetOverview: () => makeOverview({ supported: false }),
    });
    const second = renderWithQuery(
      <LocalModelCheckupStrip
        client={unsupportedClient}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );
    await waitFor(() => {
      expect(second.queryByTestId("local-model-checkup-strip")).toBeNull();
    });
    second.unmount();

    // 404 legacy server degrades silently without any error banner.
    const legacy404Client = createMockCheckupClient();
    const third = renderWithQuery(
      <LocalModelCheckupStrip
        client={legacy404Client}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );
    await waitFor(() => {
      expect(third.queryByTestId("local-model-checkup-strip")).toBeNull();
      expect(third.queryByRole("alert")).toBeNull();
    });
  });

  it("renders sample collecting state (6/20 turns) and triggers forced manual run", async () => {
    const onRun = vi.fn().mockResolvedValue({
      overview: makeOverview({ status: "advisory" }),
      report: makeReport({ low_sample_warning: true }),
    });
    const client = createMockCheckupClient({
      onGetOverview: () =>
        makeOverview({
          latest_report: null,
          sampling_progress: {
            active_hours: 4,
            min_active_hours: 24,
            min_sample_turns: 20,
            ready: false,
            valid_turns: 6,
            window_days: 7,
          },
          status: "collecting",
        }),
      onRun,
    });

    renderWithQuery(
      <LocalModelCheckupStrip
        client={client}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );

    const strip = await screen.findByTestId("local-model-checkup-strip");
    expect(
      strip.querySelector('[data-checkup-state="collecting"]'),
    ).not.toBeNull();
    expect(screen.getByText(/6\/20 turns/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("strip-try-checkup-button"));
    await waitFor(() => {
      expect(onRun).toHaveBeenCalledWith({ force: true });
    });
  });

  it("renders quiet single-line healthy capsule with 7d metrics and tuning history action", async () => {
    const client = createMockCheckupClient({
      onGetOverview: () =>
        makeOverview({
          latest_report: makeReport({ findings: [], severity: "healthy" }),
          snapshots: [makeSnapshot()],
          status: "healthy",
        }),
    });

    renderWithQuery(
      <LocalModelCheckupStrip
        client={client}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );

    const strip = await screen.findByTestId("local-model-checkup-strip");
    expect(
      strip.querySelector('[data-checkup-state="healthy"]'),
    ).not.toBeNull();
    expect(screen.getByText(/42\.6 tok\/s/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Tuning history" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Run checkup" }),
    ).toBeInTheDocument();
  });

  it("renders advisory state and snoozes for 7 days via backend API", async () => {
    const onDismiss = vi.fn().mockResolvedValue({
      ok: true,
      report_status: "snoozed",
    });
    const client = createMockCheckupClient({
      onGetOverview: () => makeOverview({ status: "advisory" }),
      onDismiss,
    });

    renderWithQuery(
      <LocalModelCheckupStrip
        client={client}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );

    await screen.findByTestId("strip-snooze-button");
    fireEvent.click(screen.getByTestId("strip-snooze-button"));

    await waitFor(() => {
      expect(onDismiss).toHaveBeenCalledWith({
        action: "snooze",
        report_id: "rep-1",
        snooze_days: 7,
      });
    });
  });

  it("highlights one-click rollback CTA when 48h verification regresses", async () => {
    const onRollback = vi.fn().mockResolvedValue({
      restored_keys: ["kv_cache_quant"],
      skipped_keys: [],
      snapshot: makeSnapshot({ status: "rolled_back", can_rollback: false }),
    });
    const client = createMockCheckupClient({
      onGetOverview: () =>
        makeOverview({
          active_verification: makeVerification({
            rollback_recommended: true,
            verdict: "regressed",
          }),
          snapshots: [makeSnapshot()],
          status: "regressed",
        }),
      onRollback,
    });

    renderWithQuery(
      <LocalModelCheckupStrip
        client={client}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );

    const rollbackBtn = await screen.findByTestId("strip-rollback-button");
    fireEvent.click(rollbackBtn);

    const confirmBtn = await screen.findByRole("button", {
      name: "Roll back now",
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(onRollback).toHaveBeenCalledWith(
        expect.objectContaining({ snapshot_id: "snap-1" }),
      );
    });
  });

  it("renders read-only copyable command for external BYOK engines without an Apply button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const client = createMockCheckupClient({
      onGetOverview: () =>
        makeOverview({
          engine_kind: "ollama",
          latest_report: makeReport({
            findings: [
              makeFinding({
                action_kind: "manual_guide",
                engine: "ollama",
                manual_commands: [
                  {
                    command:
                      "OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=2 ollama serve",
                    engine: "ollama",
                    label_code: "ollama_env",
                  },
                ],
                writable: false,
              }),
            ],
          }),
          status: "advisory",
          writable: false,
        }),
    });

    renderWithQuery(
      <LocalModelCheckupStrip
        client={client}
        computerId="cmp-1"
        externalEngineHint="ollama"
        readOnlyExternal
        tenantId="tenant-1"
      />,
    );

    const copyBtn = await screen.findByRole("button", {
      name: "Copy tuning command",
    });
    expect(screen.queryByRole("button", { name: /Apply/i })).toBeNull();

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=2 ollama serve",
      );
      expect(screen.getByText("Copied")).toBeInTheDocument();
    });
  });

  it("disables mutating controls when offline and hides controls for non-owners", async () => {
    const offlineClient = createMockCheckupClient({
      onGetOverview: () =>
        makeOverview({
          online: false,
          status: "advisory",
        }),
    });
    const offlineRender = renderWithQuery(
      <LocalModelCheckupStrip
        client={offlineClient}
        computerId="cmp-1"
        offline
        tenantId="tenant-1"
      />,
    );
    const snoozeBtn = await offlineRender.findByTestId("strip-snooze-button");
    expect(snoozeBtn).toBeDisabled();
    offlineRender.unmount();

    const nonOwnerClient = createMockCheckupClient({
      onGetOverview: () =>
        makeOverview({
          status: "critical",
          viewer_is_owner: false,
        }),
    });
    const nonOwnerRender = renderWithQuery(
      <LocalModelCheckupStrip
        client={nonOwnerClient}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );
    await nonOwnerRender.findByTestId("local-model-checkup-strip");
    expect(
      nonOwnerRender.queryByTestId("strip-open-checkup-button"),
    ).toBeNull();
    expect(nonOwnerRender.queryByTestId("strip-rollback-button")).toBeNull();
  });

  it("renders a single status indicator inside StatusPill without a duplicate leading dot (P2-2)", async () => {
    const client = createMockCheckupClient({
      onGetOverview: () =>
        makeOverview({
          active_verification: makeVerification({
            rollback_recommended: true,
            verdict: "regressed",
          }),
          snapshots: [makeSnapshot()],
          status: "regressed",
        }),
    });

    renderWithQuery(
      <LocalModelCheckupStrip
        client={client}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );

    const strip = await screen.findByTestId("local-model-checkup-strip");
    // Only the StatusPill CSS ::before dot should render (no outer size-1.5 sibling dot).
    const extraDots = strip.querySelectorAll(".rounded-full.size-1\\.5");
    expect(extraDots).toHaveLength(0);
    const dangerPills = strip.querySelectorAll(".town-badge.town-badge-danger");
    expect(dangerPills).toHaveLength(1);
  });

  it("renders gracefully when collecting/healthy/advisory overviews carry null nested objects or Go nil-slices", async () => {
    const collectingClient = createMockCheckupClient({
      onGetOverview: () =>
        ({
          ...makeOverview({ latest_report: null, status: "collecting" }),
          sampling_progress: null,
          snapshots: null,
        }) as unknown as ReturnType<typeof makeOverview>,
    });
    const first = renderWithQuery(
      <LocalModelCheckupStrip
        client={collectingClient}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );
    const collectingStrip = await first.findByTestId(
      "local-model-checkup-strip",
    );
    expect(
      collectingStrip.querySelector('[data-checkup-state="collecting"]'),
    ).not.toBeNull();
    expect(first.getByText(/0\/1 turns/)).toBeInTheDocument();
    first.unmount();

    const healthyClient = createMockCheckupClient({
      onGetOverview: () =>
        ({
          ...makeOverview({ latest_report: null, status: "healthy" }),
          current_metrics: null,
          sampling_progress: null,
          snapshots: null,
        }) as unknown as ReturnType<typeof makeOverview>,
    });
    const second = renderWithQuery(
      <LocalModelCheckupStrip
        client={healthyClient}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );
    const healthyStrip = await second.findByTestId("local-model-checkup-strip");
    expect(
      healthyStrip.querySelector('[data-checkup-state="healthy"]'),
    ).not.toBeNull();
    second.unmount();
  });

  it("prevents duplicate POSTs on rapid double-click for Try checkup and Remind in 7 days and releases lock after settlement", async () => {
    let resolveRun: (() => void) | null = null;
    const onRun = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRun = () =>
            resolve({
              overview: makeOverview({
                latest_report: null,
                status: "collecting",
              }),
              report: makeReport({ low_sample_warning: true }),
            });
        }),
    );
    const collectingClient = createMockCheckupClient({
      onGetOverview: () =>
        makeOverview({
          latest_report: null,
          status: "collecting",
        }),
      onRun,
    });

    const first = renderWithQuery(
      <LocalModelCheckupStrip
        client={collectingClient}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );
    const tryBtn = await first.findByTestId("strip-try-checkup-button");
    // Fire two synchronous clicks in the same tick before React disables the button.
    fireEvent.click(tryBtn);
    fireEvent.click(tryBtn);
    await waitFor(() => {
      expect(onRun).toHaveBeenCalledTimes(1);
      expect(resolveRun).not.toBeNull();
    });

    resolveRun!();
    await waitFor(() => {
      expect(first.getByTestId("strip-try-checkup-button")).not.toBeDisabled();
    });

    // Lock released after settlement: a subsequent click fires a second POST (and releases on rejection too).
    let rejectRun: ((reason: Error) => void) | null = null;
    onRun.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRun = reject;
        }),
    );
    fireEvent.click(first.getByTestId("strip-try-checkup-button"));
    fireEvent.click(first.getByTestId("strip-try-checkup-button"));
    await waitFor(() => {
      expect(onRun).toHaveBeenCalledTimes(2);
      expect(rejectRun).not.toBeNull();
    });
    rejectRun!(new Error("network timeout"));
    await waitFor(() => {
      expect(first.getByTestId("strip-try-checkup-button")).not.toBeDisabled();
    });
    fireEvent.click(first.getByTestId("strip-try-checkup-button"));
    await waitFor(() => {
      expect(onRun).toHaveBeenCalledTimes(3);
    });
    resolveRun!();
    first.unmount();

    let resolveDismiss: (() => void) | null = null;
    const onDismiss = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDismiss = () =>
            resolve({ ok: true, report_status: "snoozed" });
        }),
    );
    const advisoryClient = createMockCheckupClient({
      onDismiss,
      onGetOverview: () => makeOverview({ status: "advisory" }),
    });

    const second = renderWithQuery(
      <LocalModelCheckupStrip
        client={advisoryClient}
        computerId="cmp-1"
        tenantId="tenant-1"
      />,
    );
    const snoozeBtn = await second.findByTestId("strip-snooze-button");
    fireEvent.click(snoozeBtn);
    fireEvent.click(snoozeBtn);
    await waitFor(() => {
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(resolveDismiss).not.toBeNull();
    });

    resolveDismiss!();
    await waitFor(() => {
      expect(second.getByTestId("strip-snooze-button")).not.toBeDisabled();
    });

    fireEvent.click(second.getByTestId("strip-snooze-button"));
    await waitFor(() => {
      expect(onDismiss).toHaveBeenCalledTimes(2);
    });
    resolveDismiss!();
  });
});
