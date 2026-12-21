import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { actionHomeFeedQueryKey } from "@/features/action-home/action-home-query-keys";
import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomEvent } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { needsYouInboxQueryKey } from "./action-center/use-needs-you-inbox";
import {
  applyTeamHubEventSignal,
  EVENT_SIGNAL_BATCH_WINDOW_MS,
  TeamHubEventSync,
} from "./event-sync";
import { artifactPreviewCache } from "./files/artifact-preview-cache";
import {
  tenantRoomActivityQueryKey,
  tenantRoomsQueryKey,
} from "./room-queries";
import { tenantSideChatsQueryKey } from "./side-chat/side-chat-queries";

function makeMessageCreatedEvent(seq: number): TeamHubRoomEvent {
  return {
    event_id: `event-msg-${seq}`,
    event_type: "message.created",
    occurred_at: "2026-12-21T10:00:00Z",
    payload: { kind: "message.created" },
    room_id: "room-1",
    room_seq: seq,
    tenant_id: "tenant-a",
  } as TeamHubRoomEvent;
}

describe("TeamHubEventSync deduplication & burst coalescing (C-28)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("refreshes tenantSideChats only once (not twice) on a single message.created event", async () => {
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    await applyTeamHubEventSignal(queryClient, {
      event: makeMessageCreatedEvent(1),
      type: "room.event",
    });

    const sideChatKeyJson = JSON.stringify(tenantSideChatsQueryKey("tenant-a"));
    const sideChatCalls = invalidateSpy.mock.calls.filter(
      ([filters]) => JSON.stringify(filters?.queryKey) === sideChatKeyJson,
    );
    expect(sideChatCalls).toHaveLength(1);
    queryClient.clear();
  });

  it("coalesces 10 message.created events within 50ms into one invalidation per unique key", async () => {
    const fixture = createTestTeamHubRuntime();
    let listener: ((signal: TeamHubEventSignal) => void) | undefined;
    const runtime = {
      ...fixture,
      events: {
        ...fixture.events,
        subscribeSignals: vi.fn((cb: (signal: TeamHubEventSignal) => void) => {
          listener = cb;
          return vi.fn();
        }),
      },
    };
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const sideChatsFetch = vi.fn().mockResolvedValue({ items: [] });
    const stopSideChats = new QueryObserver(queryClient, {
      queryFn: sideChatsFetch,
      queryKey: tenantSideChatsQueryKey("tenant-a"),
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => undefined);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(sideChatsFetch).toHaveBeenCalledTimes(1);

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamHubEventSync />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    invalidateSpy.mockClear();

    // Emit 10 message.created SSE events spread over 50ms.
    for (let i = 1; i <= 10; i += 1) {
      listener?.({
        event: makeMessageCreatedEvent(i),
        type: "room.event",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5);
      });
    }

    // Flush the remaining coalescing window.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 10);
    });

    const expectedUniqueKeys = [
      tenantRoomsQueryKey("tenant-a"),
      tenantSideChatsQueryKey("tenant-a"),
      tenantRoomActivityQueryKey("tenant-a"),
      needsYouInboxQueryKey("tenant-a"),
      actionHomeFeedQueryKey("tenant-a"),
    ];

    for (const key of expectedUniqueKeys) {
      const serialized = JSON.stringify(key);
      const calls = invalidateSpy.mock.calls.filter(
        ([filters]) => JSON.stringify(filters?.queryKey) === serialized,
      );
      expect(calls).toHaveLength(1);
    }

    // Active observer refetched once for the entire burst (initial + 1).
    expect(sideChatsFetch).toHaveBeenCalledTimes(2);

    stopSideChats();
    view.unmount();
    queryClient.clear();
  });

  it("clears pending batch timer on unmount and clears artifact previews immediately on document-access", async () => {
    const fixture = createTestTeamHubRuntime();
    let listener: ((signal: TeamHubEventSignal) => void) | undefined;
    const runtime = {
      ...fixture,
      events: {
        ...fixture.events,
        subscribeSignals: vi.fn((cb: (signal: TeamHubEventSignal) => void) => {
          listener = cb;
          return vi.fn();
        }),
      },
    };
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const clearCacheSpy = vi.spyOn(artifactPreviewCache, "clear");

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamHubEventSync />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    listener?.({
      hint: {
        id: "doc-1",
        resource: "document-access",
        tenant_id: "tenant-a",
      },
      type: "resource.invalidated",
    });

    // Security invariant: retained preview bytes are cleared synchronously before the batch window elapses.
    expect(clearCacheSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Unmount before batch timer fires: timer is cleared with 0 leaked invalidations.
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS * 2);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    queryClient.clear();
  });
});
