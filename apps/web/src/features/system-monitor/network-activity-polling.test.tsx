import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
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
}

describe("Wave 1D C-08 idle network activity polling & snapshot stability", () => {
  afterEach(() => {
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
});
