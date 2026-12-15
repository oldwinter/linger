import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoomActionReceiptCollector } from "@/features/rooms/chat/action-receipt/room-action-receipt-collector";
import {
  browserRecords,
  type ActivityEvent,
} from "@/features/teamhub/network-observation";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";

import ComposerNetwork from "./composer-network";
import { useActivity, type ActivitySnapshot } from "./network-activity";

function createLocalActivityClient(events: ActivityEvent[]) {
  const fetchRequest = vi.fn(async () =>
    Response.json({
      confirm: false,
      events,
      pending: [],
    }),
  );
  const client = createHttpTeamHubClient({
    baseUrl: "http://127.0.0.1",
    fetchRequest,
  });
  return { client, fetchRequest };
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: hidden ? "hidden" : "visible",
  });
}

describe("Wave 1D C-08 idle network activity polling & snapshot stability", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setDocumentHidden(false);
    browserRecords(true);
  });

  it("preserves ActivitySnapshot reference identity across identical polls", async () => {
    const fixedEvents: ActivityEvent[] = [
      {
        at: Date.now() - 500,
        boundary: "local",
        estimated: false,
        id: "evt-stable-1",
        kind: "prompt",
        received: 32,
        sent: 64,
        source: "model",
        state: "complete",
        target: "127.0.0.1",
      },
    ];
    const { client } = createLocalActivityClient(fixedEvents);
    const queryClient = new QueryClient();
    const snapshots: Array<ActivitySnapshot | undefined> = [];
    let refetchNow: (() => Promise<unknown>) | undefined;

    function Observer() {
      const activity = useActivity(client, "tenant-1", {
        pollIntervalMs: false,
      });
      refetchNow = () => activity.query.refetch();
      snapshots.push(activity.query.data);
      return null;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <Observer />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(snapshots.find(Boolean)).toBeDefined();
    });
    const first = snapshots.find(Boolean)!;

    await act(async () => {
      await refetchNow?.();
    });

    const settled = snapshots.filter(Boolean);
    expect(settled.at(-1)).toBe(first);
    expect(settled.at(-1)?.events).toBe(first.events);
  });

  it("pauses 1 Hz polling while hidden and refreshes on visibilitychange", async () => {
    vi.useFakeTimers();
    const { client, fetchRequest } = createLocalActivityClient([]);
    const queryClient = new QueryClient();

    function PollingObserver() {
      useActivity(client, "tenant-1", { pollIntervalMs: 1000 });
      return null;
    }

    setDocumentHidden(true);
    render(
      <QueryClientProvider client={queryClient}>
        <PollingObserver />
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const callsAfterMount = fetchRequest.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(fetchRequest.mock.calls.length).toBe(callsAfterMount);

    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(fetchRequest.mock.calls.length).toBeGreaterThan(callsAfterMount);
  });

  it("performs zero 1 Hz background polls when ComposerNetwork and RoomActionReceiptCollector are idle", async () => {
    vi.useFakeTimers();
    const { client, fetchRequest } = createLocalActivityClient([]);
    const queryClient = new QueryClient();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ComposerNetwork
            client={client}
            room="room-idle"
            tenantId="tenant-1"
          />
          <RoomActionReceiptCollector
            client={client}
            messages={[]}
            roomId="room-idle"
            runStatuses={[]}
            runtimePresentationEventsByRunStatusId={{}}
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const initialCalls = fetchRequest.mock.calls.length;
    expect(initialCalls).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchRequest.mock.calls.length).toBe(initialCalls);
  });

  it("discovers newly arriving server.pending approvals in an idle room via safety poll and visibility return (#1628)", async () => {
    vi.useFakeTimers();
    let pending: Array<Record<string, unknown>> = [];
    const fetchRequest = vi.fn(async () =>
      Response.json({
        confirm: true,
        events: [],
        pending,
      }),
    );
    const client = createHttpTeamHubClient({
      baseUrl: "http://127.0.0.1",
      fetchRequest,
    });
    const queryClient = new QueryClient();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ComposerNetwork
            client={client}
            room="room-idle"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(fetchRequest.mock.calls.length).toBe(1);
    expect(document.querySelectorAll("[data-approval-pending]")).toHaveLength(
      0,
    );

    // Inject a pending approval from another room while this room is idle.
    pending = [
      {
        at: Date.now(),
        boundary: "internet",
        estimated: false,
        id: "pend-1",
        kind: "query",
        received: 0,
        room: "room_other",
        sent: 0,
        source: "search",
        state: "pending",
        target: "203.0.113.10",
      },
    ];

    // Low-frequency safety poll (15s) discovers the new pending approval.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_100);
    });
    expect(fetchRequest.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(
      document.querySelectorAll("[data-approval-pending]").length,
    ).toBeGreaterThanOrEqual(1);

    // Returning to a visible tab also refreshes immediately even if cached snapshot had 0 pending.
    cleanup();
    pending = [];
    const visFetch = vi.fn(async () =>
      Response.json({ confirm: true, events: [], pending }),
    );
    const visClient = createHttpTeamHubClient({
      baseUrl: "http://127.0.0.1",
      fetchRequest: visFetch,
    });
    const visQueryClient = new QueryClient();

    render(
      <MemoryRouter>
        <QueryClientProvider client={visQueryClient}>
          <ComposerNetwork
            client={visClient}
            room="room-idle"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(visFetch.mock.calls.length).toBe(1);

    setDocumentHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));
    pending = [
      {
        at: Date.now(),
        boundary: "internet",
        estimated: false,
        id: "pend-2",
        kind: "query",
        received: 0,
        room: "room-idle",
        sent: 0,
        source: "search",
        state: "pending",
        target: "203.0.113.20",
      },
    ];
    // No polling while tab is hidden.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(visFetch.mock.calls.length).toBe(1);

    // Tab returns visible -> refreshes immediately and shows pending badge.
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(visFetch.mock.calls.length).toBe(2);
    expect(screen.getByTestId("composer-network-trigger")).toHaveAttribute(
      "data-approval-pending",
      "",
    );
  });

  it("lights up live via-Internet status from the latest off-device event in ascending arrays (#1628)", async () => {
    const now = Date.now();
    const events: ActivityEvent[] = [
      {
        at: now - 10_000,
        boundary: "internet",
        estimated: false,
        id: "evt-old",
        kind: "prompt",
        received: 256,
        room: "room-1",
        sent: 1536,
        source: "model",
        state: "complete",
        target: "203.0.113.5",
        turn: "turn-1",
      },
      {
        at: now - 100,
        boundary: "internet",
        estimated: false,
        id: "evt-fresh",
        kind: "query",
        received: 128,
        room: "room-1",
        sent: 64,
        source: "search",
        state: "complete",
        target: "203.0.113.6",
        turn: "turn-1",
      },
    ];
    const { client } = createLocalActivityClient(events);
    const queryClient = new QueryClient();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ComposerNetwork
            client={client}
            room="room-1"
            tenantId="tenant-1"
            turn="turn-1"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const trigger = await waitFor(() => {
      const btn = screen.getByTestId("composer-network-trigger");
      expect(btn.getAttribute("title")).toBe("Search terms → Internet");
      return btn;
    });
    expect(trigger).toHaveTextContent("Search terms → Internet");
  });

  it("does not re-register document visibilitychange listener across ComposerNetwork re-renders (#1628)", async () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const { client } = createLocalActivityClient([]);
    const queryClient = new QueryClient();

    const tree = (model: string) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ComposerNetwork
            client={client}
            model={model}
            room="room-stable"
            tenantId="tenant-1"
          />
        </QueryClientProvider>
      </MemoryRouter>
    );

    const { rerender } = render(tree("model-a"));
    await waitFor(() =>
      expect(
        addSpy.mock.calls.filter(([type]) => type === "visibilitychange"),
      ).toHaveLength(1),
    );
    expect(
      removeSpy.mock.calls.filter(([type]) => type === "visibilitychange"),
    ).toHaveLength(0);

    rerender(tree("model-b"));
    rerender(tree("model-c"));
    rerender(tree("model-d"));

    expect(
      addSpy.mock.calls.filter(([type]) => type === "visibilitychange"),
    ).toHaveLength(1);
    expect(
      removeSpy.mock.calls.filter(([type]) => type === "visibilitychange"),
    ).toHaveLength(0);
  });
});
