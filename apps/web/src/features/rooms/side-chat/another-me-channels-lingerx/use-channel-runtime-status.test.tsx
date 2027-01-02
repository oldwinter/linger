import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopIMessageStatus } from "@/features/local-computer/desktop-imessage";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { ChannelRoomHeaderBreadcrumb } from "./channel-room-header-breadcrumb";
import {
  resolveChannelVisualStatus,
  resolveIMessageVisualStatus,
  useChannelRuntimeStatusMap,
} from "./use-channel-runtime-status";

const VALID_CONNECTED_STATUS: DesktopIMessageStatus = {
  enabled: true,
  handles: ["+14155550100"],
  runtime: "ready",
  fullDisk: "granted",
  messagesAutomation: "granted",
  iMessageSignedIn: "yes",
  iMessageAccount: "bot@icloud.com",
  ready: true,
  bridge: "running",
};

function installDesktopIMessageBridge(initialStatus: unknown) {
  let listener: ((next: unknown) => void) | undefined;
  const api = {
    getStatus: vi.fn(async () => initialStatus),
    onStatus: vi.fn((callback: (next: unknown) => void) => {
      listener = callback;
      return () => {
        listener = undefined;
      };
    }),
  };
  (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };
  return {
    api,
    push: (next: unknown) => listener?.(next),
  };
}

function StatusProbe() {
  const { byProvider } = useChannelRuntimeStatusMap({
    enabled: true,
    hasIMessageRoom: true,
    hasNetworkChannelRoom: false,
  });
  const imessage = byProvider.get("imessage");
  return (
    <div data-testid="imessage-status">
      {imessage ? `${imessage.health}:${imessage.reason}` : "none"}
    </div>
  );
}

function renderStatusProbe() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = { client: { api: {} } } as unknown as TeamHubRuntime;
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <StatusProbe />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("resolveIMessageVisualStatus", () => {
  it("guards direct calls with unsanitized handles: null, non-array handles, or malformed objects", () => {
    expect(resolveIMessageVisualStatus(null as never, false).reason).toBe(
      "unknown",
    );
    expect(resolveIMessageVisualStatus(["bad"] as never, false).reason).toBe(
      "unknown",
    );

    const nullHandlesPairing = resolveIMessageVisualStatus(
      {
        ...VALID_CONNECTED_STATUS,
        handles: null as never,
        pairing: { code: "4821", expiresAt: "2026-12-31T10:00:00Z" },
      },
      false,
    );
    expect(nullHandlesPairing.reason).toBe("waiting_pairing");

    const nonArrayHandles = resolveIMessageVisualStatus(
      {
        ...VALID_CONNECTED_STATUS,
        handles: "not-an-array" as never,
      },
      false,
    );
    expect(nonArrayHandles.reason).toBe("needs_setup");

    const garbageHandleEntries = resolveIMessageVisualStatus(
      {
        ...VALID_CONNECTED_STATUS,
        handles: [null, { bad: true }] as never,
      },
      false,
    );
    expect(garbageHandleEntries.reason).toBe("needs_setup");

    const malformedPairing = resolveIMessageVisualStatus(
      {
        ...VALID_CONNECTED_STATUS,
        handles: [],
        pairing: { code: null } as never,
      },
      false,
    );
    expect(malformedPairing.reason).toBe("needs_setup");

    expect(
      resolveChannelVisualStatus({
        channel: "imessage",
        desktopIMessage: {
          ...VALID_CONNECTED_STATUS,
          handles: null as never,
        },
      }).reason,
    ).toBe("needs_setup");
  });

  it("preserves benign valid connected iMessage status behavior", () => {
    const status = resolveIMessageVisualStatus(VALID_CONNECTED_STATUS, false);
    expect(status.health).toBe("connected");
    expect(status.reason).toBe("connected");
    expect(status.tone).toBe("success");
  });
});

describe("useChannelRuntimeStatusMap desktop iMessage IPC guards", () => {
  it("normalizes malformed getStatus and onStatus payloads and ignores null updates without wiping valid state", async () => {
    const { push } = installDesktopIMessageBridge({
      enabled: true,
      handles: null,
      runtime: "ready",
      fullDisk: "granted",
      messagesAutomation: "granted",
      iMessageSignedIn: "yes",
      ready: true,
      bridge: "running",
    });

    renderStatusProbe();
    await waitFor(() =>
      expect(screen.getByTestId("imessage-status")).toHaveTextContent(
        "warning:needs_setup",
      ),
    );

    // Malformed handles entries filter out cleanly without crashing.
    act(() => {
      push({
        enabled: true,
        handles: [null, { bad: true }],
        runtime: "ready",
        fullDisk: "granted",
        messagesAutomation: "granted",
        iMessageSignedIn: "yes",
        ready: true,
        bridge: "running",
      });
    });
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "warning:needs_setup",
    );

    // Valid connected payload transitions to connected.
    act(() => {
      push(VALID_CONNECTED_STATUS);
    });
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "connected:connected",
    );

    // Non-object / null IPC payloads are ignored and never wipe last valid state.
    act(() => {
      push(null);
      push(undefined);
      push("corrupt");
      push(["bad"]);
    });
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "connected:connected",
    );

    // Empty or unrelated plain objects are rejected and never wipe connected state.
    act(() => {
      push({ bad: true });
      push({});
      push({ error: "ipc_timeout" });
    });
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "connected:connected",
    );
  });

  it("handles partial bridges, non-function onStatus returns, and synchronous throws safely", () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: {} };
    const partialView = renderStatusProbe();
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "unknown:unknown",
    );
    expect(() => partialView.unmount()).not.toThrow();

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      imessage: {
        getStatus: vi.fn(() => {
          throw new Error("sync boom");
        }),
        onStatus: vi.fn(() => undefined),
      },
    };
    const undefinedOffView = renderStatusProbe();
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "unknown:unknown",
    );
    expect(() => undefinedOffView.unmount()).not.toThrow();

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      imessage: {
        getStatus: vi.fn(() => undefined),
        onStatus: vi.fn(() => {
          throw new Error("subscribe boom");
        }),
      },
    };
    const throwingSubscribeView = renderStatusProbe();
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "unknown:unknown",
    );
    expect(() => throwingSubscribeView.unmount()).not.toThrow();
  });

  it("keeps Room header status connected when onStatus emits empty or error objects", async () => {
    const { push } = installDesktopIMessageBridge(VALID_CONNECTED_STATUS);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = { client: { api: {} } } as unknown as TeamHubRuntime;
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ChannelRoomHeaderBreadcrumb
              channel="imessage"
              roomName="iMessage"
              tenantId="ten_1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const pill = await screen.findByTestId("channel-header-status-pill");
    expect(pill).toHaveAttribute("data-channel-header-status", "connected");

    act(() => {
      push({});
      push({ error: "ipc_timeout" });
    });

    expect(screen.getByTestId("channel-header-status-pill")).toHaveAttribute(
      "data-channel-header-status",
      "connected",
    );
  });

  it("handles null initial getStatus payload safely without crashing", async () => {
    const { push } = installDesktopIMessageBridge(null);
    renderStatusProbe();
    await waitFor(() =>
      expect(screen.getByTestId("imessage-status")).toHaveTextContent(
        "unknown:unknown",
      ),
    );

    act(() => {
      push(VALID_CONNECTED_STATUS);
    });
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "connected:connected",
    );
  });

  it("discards stale out-of-order getStatus() after onStatus(signed_out) across hook and Room header (no split-brain)", async () => {
    const pendingResolvers: Array<(value: unknown) => void> = [];
    const listeners = new Set<(next: unknown) => void>();
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      imessage: {
        getStatus: vi.fn(
          () =>
            new Promise((resolve) => {
              pendingResolvers.push(resolve);
            }),
        ),
        onStatus: vi.fn((callback: (next: unknown) => void) => {
          listeners.add(callback);
          return () => {
            listeners.delete(callback);
          };
        }),
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = { client: { api: {} } } as unknown as TeamHubRuntime;
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <StatusProbe />
            <ChannelRoomHeaderBreadcrumb
              channel="imessage"
              roomName="iMessage"
              tenantId="ten_1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(pendingResolvers.length).toBeGreaterThanOrEqual(2);

    // Live onStatus pushes signed_out BEFORE earlier getStatus() promises resolve.
    const signedOut: DesktopIMessageStatus = {
      ...VALID_CONNECTED_STATUS,
      bridge: "signed_out",
      iMessageSignedIn: "no",
      ready: false,
    };
    act(() => {
      for (const listener of listeners) listener(signedOut);
    });
    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "danger:signed_out",
    );
    expect(screen.getByTestId("channel-header-status-pill")).toHaveAttribute(
      "data-channel-header-status",
      "danger",
    );

    // Now every stale getStatus() resolves with old connected state -> must be discarded!
    await act(async () => {
      while (pendingResolvers.length > 0) {
        pendingResolvers.shift()!(VALID_CONNECTED_STATUS);
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("imessage-status")).toHaveTextContent(
      "danger:signed_out",
    );
    expect(screen.getByTestId("channel-header-status-pill")).toHaveAttribute(
      "data-channel-header-status",
      "danger",
    );
  });
});
