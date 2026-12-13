import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import {
  buildLiveCenterModel,
  DEFAULT_LIVE_CENTER_FILTER,
} from "@/features/rooms/action-center/live-center-model";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import {
  LiveCenterCheckupStrip,
  LocalModelCheckupSlot,
  ModelSwitchCheckupDot,
  SimpleModeCheckupNotice,
} from "./checkup-global-surfaces";
import { FORBIDDEN_SIMPLE_JARGON_RE } from "./checkup-rules";
import { tenantLocalHealthSummaryQueryKey } from "./checkup-queries";
import {
  createMockCheckupClient,
  makeComputerSummary,
  makeOverview,
  makeTenantSummary,
} from "./checkup-test-support";

let activeQueryClient: QueryClient | null = null;

function createTestQueryClient() {
  activeQueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return activeQueryClient;
}

function wrapProviders({
  children,
  client,
  queryClient,
  initialEntries = ["/t/tenant-1/settings/models"],
  simple = false,
}: {
  children: React.ReactNode;
  client: TeamHubClient;
  queryClient: QueryClient;
  initialEntries?: string[];
  simple?: boolean;
}) {
  const inner = (
    <MemoryRouter initialEntries={initialEntries}>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={{ client } as never}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  if (!simple) return inner;
  return (
    <InterfaceContext
      value={
        {
          busy: false,
          choose: vi.fn(),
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
      {inner}
    </InterfaceContext>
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

describe("L1 global surfaces & L0 slot", () => {
  it("enforces Simple Mode 2.5s idle debounce, collision avoidance, rerender stability, and dismiss persistence", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });

    const onDismiss = vi.fn().mockResolvedValue({
      ok: true,
      report_status: "snoozed",
    });
    const client = createMockCheckupClient({
      onDismiss,
      onGetOverview: () => makeOverview({ status: "advisory" }),
      onGetSummary: () => makeTenantSummary(),
    });
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(
      tenantLocalHealthSummaryQueryKey("tenant-1"),
      makeTenantSummary(),
    );

    // 1. Busy state suppresses the notice even past 2.5s.
    const { rerender } = render(
      wrapProviders({
        children: <SimpleModeCheckupNotice busy tenantId="tenant-1" />,
        client,
        queryClient,
        simple: true,
      }),
    );
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.queryByTestId("simple-mode-checkup-notice")).toBeNull();

    // 2. When idle begins, stays hidden before 2.5s; unrelated rerender does NOT reset the timer!
    rerender(
      wrapProviders({
        children: <SimpleModeCheckupNotice busy={false} tenantId="tenant-1" />,
        client,
        queryClient,
        simple: true,
      }),
    );
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    expect(screen.queryByTestId("simple-mode-checkup-notice")).toBeNull();

    // Trigger an unrelated parent rerender while timer is partway through.
    rerender(
      wrapProviders({
        children: <SimpleModeCheckupNotice busy={false} tenantId="tenant-1" />,
        client,
        queryClient,
        simple: true,
      }),
    );
    act(() => {
      vi.advanceTimersByTime(1_100);
    });

    const notice = screen.getByTestId("simple-mode-checkup-notice");
    expect(notice).toBeInTheDocument();
    expect(notice.textContent ?? "").not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);

    // 3. Real browser pointer sequence (pointerdown -> click) must NOT tear down the notice before onClick fires.
    const snoozeButton = screen.getByTestId("simple-notice-snooze-button");
    fireEvent.pointerDown(snoozeButton);
    expect(
      screen.getByTestId("simple-mode-checkup-notice"),
    ).toBeInTheDocument();
    fireEvent.click(snoozeButton);
    expect(screen.queryByTestId("simple-mode-checkup-notice")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(onDismiss).toHaveBeenCalledWith({
      action: "snooze",
      report_id: "rep-1",
      snooze_days: 7,
    });
  });

  it("blocks SimpleModeCheckupNotice while another modal dialog is open", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });

    const client = createMockCheckupClient({
      onGetSummary: () => makeTenantSummary(),
    });
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(
      tenantLocalHealthSummaryQueryKey("tenant-1"),
      makeTenantSummary(),
    );

    render(
      wrapProviders({
        children: (
          <>
            <div aria-modal="true" role="dialog" />
            <SimpleModeCheckupNotice busy={false} tenantId="tenant-1" />
          </>
        ),
        client,
        queryClient,
        simple: true,
      }),
    );
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.queryByTestId("simple-mode-checkup-notice")).toBeNull();
  });

  it("renders LiveCenterCheckupStrip only when actionable and never alters LiveCenter needsYouCount", async () => {
    const client = createMockCheckupClient({
      onGetSummary: () =>
        makeTenantSummary({
          actionable_count: 3,
          computers: [
            makeComputerSummary({
              actionable_finding_count: 3,
              computer_id: "cmp-studio",
              status: "critical",
            }),
          ],
          highest_severity: "critical",
        }),
    });
    const queryClient = createTestQueryClient();

    render(
      wrapProviders({
        children: <LiveCenterCheckupStrip tenantId="tenant-1" />,
        client,
        queryClient,
      }),
    );

    const strip = await screen.findByTestId("live-center-checkup-strip");
    expect(strip).toHaveAttribute("data-checkup-severity", "critical");
    const link = strip.querySelector("a");
    expect(link?.getAttribute("href")).toBe(
      "/t/tenant-1/settings/models?computer=cmp-studio&checkup=open",
    );

    // Confirm Live Center model's needsYouCount remains 0 when no agent approvals/tasks exist.
    const liveCenterModel = buildLiveCenterModel({
      agents: [],
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: {
        counts: {
          needs_you: 0,
          snoozed: 0,
          waiting: 0,
        },
        decisions: [],
        due_tracking_items: [],
        generated_at: new Date().toISOString(),
        herdr_terminals: [],
        waiting_work_items: [],
      },
      nowMs: Date.now(),
      rooms: [],
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });
    expect(liveCenterModel.counts.needsYou).toBe(0);
  });

  it("renders ModelSwitchCheckupDot only for local agents with actionable health status", async () => {
    const client = createMockCheckupClient({
      onGetOverview: () => makeOverview({ status: "advisory" }),
      onGetSummary: () =>
        makeTenantSummary({
          computers: [
            makeComputerSummary({
              computer_id: "cmp-local",
              status: "advisory",
            }),
          ],
        }),
    });
    const queryClient = createTestQueryClient();

    // Cloud agent renders no dot.
    const cloudView = render(
      wrapProviders({
        children: (
          <ModelSwitchCheckupDot
            client={client}
            runtime={{ placement: { type: "cloud" } }}
            tenantId="tenant-1"
          />
        ),
        client,
        queryClient,
      }),
    );
    expect(cloudView.queryByTestId("model-switch-checkup-dot")).toBeNull();
    cloudView.unmount();

    // Local agent lights up warning dot and opens modal on click.
    render(
      wrapProviders({
        children: (
          <ModelSwitchCheckupDot
            client={client}
            runtime={{
              placement: { computer_id: "cmp-local", type: "local" },
            }}
            tenantId="tenant-1"
          />
        ),
        client,
        queryClient,
      }),
    );

    const dot = await screen.findByTestId("model-switch-checkup-dot");
    expect(dot).toHaveAttribute("data-checkup-dot-tone", "warning");
    fireEvent.click(dot);
    await waitFor(() => {
      expect(
        screen.getByTestId("local-model-checkup-modal-body"),
      ).toBeInTheDocument();
    });
  });

  it("consumes ?checkup=open in LocalModelCheckupSlot to open the workbench automatically", async () => {
    const client = createMockCheckupClient({
      onGetOverview: () => makeOverview({ status: "advisory" }),
    });
    const queryClient = createTestQueryClient();

    render(
      wrapProviders({
        children: (
          <LocalModelCheckupSlot
            client={client}
            computerId="cmp-mac-1"
            offline={false}
            tenantId="tenant-1"
          />
        ),
        client,
        initialEntries: ["/t/tenant-1/settings/models?checkup=open"],
        queryClient,
      }),
    );

    expect(
      await screen.findByTestId("local-model-checkup-modal-body"),
    ).toBeInTheDocument();
  });
});
