import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AirgapCapsule } from "./airgap-capsule";
import { AirgapProvider, useAirgap } from "./airgap-context";
import {
  normalizeAirgapEnforcement,
  normalizeAirgapPatch,
} from "./airgap-types";

interface MockDesktopAirgapBridge {
  getState: ReturnType<typeof vi.fn>;
  setEnabled: ReturnType<typeof vi.fn>;
  onState: ReturnType<typeof vi.fn>;
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
}

describe("Wave 1D C-09 AirgapSync visibility gating & unchanged-state dedup", () => {
  const desktopWindow = window as unknown as {
    lingerDesktop?: { airgap?: MockDesktopAirgapBridge };
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setDocumentHidden(false);
    delete desktopWindow.lingerDesktop;
  });

  it("skips 5s local HTTP polling while hidden, refreshes on visibilitychange, cleans up on unmount, and avoids identical-state consumer re-renders", async () => {
    await import("./airgap-sync");
    vi.useFakeTimers();

    const airgapPayload = {
      blocked_count: 2,
      enabled: true,
      enforcement: {
        daemon: "active",
        desktop: "active",
        node_services: "active",
        teamhub: "active",
      },
      source: "user",
      updated_at: "2026-12-06T12:00:00Z",
    };
    const fetchRequest = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("/v0/local/airgap")) {
        return Response.json(airgapPayload);
      }
      return Response.json({ items: [] });
    });
    const baseRuntime = createTestTeamHubRuntime();
    const httpClient = createHttpTeamHubClient({
      baseUrl: "http://127.0.0.1",
      fetchRequest,
    });
    const runtime: TeamHubRuntime = {
      ...baseRuntime,
      client: httpClient,
    };

    const airgapPollCount = () =>
      fetchRequest.mock.calls.filter(([input]) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        return url.includes("/v0/local/airgap");
      }).length;

    let consumerRenders = 0;
    function AirgapConsumer() {
      const state = useAirgap();
      consumerRenders += 1;
      return <span data-testid="airgap-enabled">{String(state.enabled)}</span>;
    }

    const view = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AirgapProvider>
          <AirgapConsumer />
        </AirgapProvider>
      </TeamHubRuntimeProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const callsAfterBoot = airgapPollCount();
    expect(callsAfterBoot).toBeGreaterThanOrEqual(1);
    const rendersAfterSettled = consumerRenders;

    // Two visible 5s ticks return identical state -> 0 extra consumer re-renders.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(airgapPollCount()).toBeGreaterThan(callsAfterBoot);
    expect(consumerRenders).toBe(rendersAfterSettled);

    // Hide document -> 0 polls over 15 seconds.
    setDocumentHidden(true);
    const callsWhenHidden = airgapPollCount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(airgapPollCount()).toBe(callsWhenHidden);

    // Return to visible -> immediate refresh with 0 extra consumer re-renders.
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(airgapPollCount()).toBeGreaterThan(callsWhenHidden);
    expect(consumerRenders).toBe(rendersAfterSettled);

    // Unmount cleans up interval cleanly.
    const callsBeforeUnmount = airgapPollCount();
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(airgapPollCount()).toBe(callsBeforeUnmount);
  });

  it("keeps polling and applies toggles when local responses omit enforcement", async () => {
    await import("./airgap-sync");
    vi.useFakeTimers();
    const fetchRequest = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ enabled: true, blocked_count: 3 }))
      .mockResolvedValueOnce(Response.json({ enabled: false }))
      .mockResolvedValueOnce(
        Response.json({ enabled: true, enforcement: { teamhub: "active" } }),
      );
    const runtime = {
      ...createTestTeamHubRuntime(),
      client: createHttpTeamHubClient({
        baseUrl: "http://127.0.0.1",
        fetchRequest,
      }),
    };
    const { result } = renderHook(useAirgap, {
      wrapper: ({ children }) => (
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider>{children}</AirgapProvider>
        </TeamHubRuntimeProvider>
      ),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(result.current).toMatchObject({
      enabled: true,
      blockedCount: 3,
      hasUnreachableProcess: true,
      enforcement: { nodeServices: "unreachable", teamhub: "unreachable" },
    });
    await act(() => result.current.setEnabled(false));
    expect(fetchRequest.mock.calls[1]?.[0].method).toBe("PUT");
    expect(result.current).toMatchObject({ enabled: false, busy: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchRequest.mock.calls[2]?.[0].method).toBe("GET");
    expect(result.current.enabled).toBe(true);
    expect(result.current.enforcement).toEqual({
      nodeServices: "unreachable",
      teamhub: "active",
    });
  });

  it("avoids AirgapContext consumer re-renders on identical desktop bridge updates and unsubscribes on unmount", async () => {
    await import("./airgap-sync");
    const statePayload = {
      blockedCount: 3,
      enabled: true,
      enforcement: {
        daemon: "active" as const,
        desktop: "active" as const,
        nodeServices: "active" as const,
        teamhub: "active" as const,
      },
      source: "user" as const,
      updatedAt: "2026-12-06T12:00:00Z",
    };
    let onStateListener: ((payload: typeof statePayload) => void) | undefined;
    const unsubscribe = vi.fn();
    const bridge: MockDesktopAirgapBridge = {
      getState: vi.fn(async () => ({ ...statePayload })),
      onState: vi.fn((listener: (payload: typeof statePayload) => void) => {
        onStateListener = listener;
        return unsubscribe;
      }),
      setEnabled: vi.fn(async () => ({ ...statePayload })),
    };
    desktopWindow.lingerDesktop = { airgap: bridge };

    let consumerRenders = 0;
    function Consumer() {
      const state = useAirgap();
      consumerRenders += 1;
      return <span>{state.blockedCount}</span>;
    }

    const view = render(
      <AirgapProvider>
        <Consumer />
      </AirgapProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bridge.getState).toHaveBeenCalledTimes(1);
    const rendersAfterBoot = consumerRenders;

    act(() => {
      onStateListener?.({ ...statePayload });
      onStateListener?.({ ...statePayload });
    });
    expect(consumerRenders).toBe(rendersAfterBoot);

    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("normalizes null, omitted, non-object, and partially invalid enforcement snapshots fail-closed", () => {
    expect(
      normalizeAirgapEnforcement(null, { includeDesktopProcesses: true }),
    ).toEqual({
      desktop: "unreachable",
      daemon: "unreachable",
      teamhub: "unreachable",
      nodeServices: "unreachable",
    });

    expect(
      normalizeAirgapEnforcement("active", { includeDesktopProcesses: true }),
    ).toEqual({
      desktop: "unreachable",
      daemon: "unreachable",
      teamhub: "unreachable",
      nodeServices: "unreachable",
    });

    expect(
      normalizeAirgapEnforcement(
        {
          desktop: "active",
          daemon: null,
          teamhub: "bogus",
        },
        { includeDesktopProcesses: true },
      ),
    ).toEqual({
      desktop: "active",
      daemon: "unreachable",
      teamhub: "unreachable",
      nodeServices: "unreachable",
    });

    expect(normalizeAirgapEnforcement(null)).toEqual({
      teamhub: "unreachable",
      nodeServices: "unreachable",
    });

    expect(
      normalizeAirgapEnforcement({
        desktop: null,
        daemon: "unknown",
        teamhub: "active",
        node_services: "active",
      }),
    ).toEqual({
      desktop: "unreachable",
      daemon: "unreachable",
      teamhub: "active",
      nodeServices: "active",
    });

    expect(
      normalizeAirgapPatch(null, { includeDesktopProcesses: true }),
    ).toEqual({
      available: true,
      enforcement: {
        desktop: "unreachable",
        daemon: "unreachable",
        teamhub: "unreachable",
        nodeServices: "unreachable",
      },
    });

    expect(
      normalizeAirgapPatch(
        {
          enabled: true,
          blockedCount: -7,
          enforcement: null,
        },
        { includeDesktopProcesses: true },
      ),
    ).toEqual({
      available: true,
      enabled: true,
      updatedAt: undefined,
      source: undefined,
      blockedCount: 0,
      enforcement: {
        desktop: "unreachable",
        daemon: "unreachable",
        teamhub: "unreachable",
        nodeServices: "unreachable",
      },
    });
  });

  it("recovers safely when desktop IPC returns enforcement: null, omits enforcement, or pushes malformed payloads", async () => {
    await import("./airgap-sync");
    let onStateListener: ((payload: unknown) => void) | undefined;
    const unsubscribe = vi.fn();
    const bridge: MockDesktopAirgapBridge = {
      getState: vi.fn(async () => ({
        enabled: true,
        blockedCount: 0,
        enforcement: null,
      })),
      onState: vi.fn((listener: (payload: unknown) => void) => {
        onStateListener = listener;
        return unsubscribe;
      }),
      setEnabled: vi.fn(async (nextEnabled: boolean) => ({
        enabled: nextEnabled,
        enforcement: null,
      })),
    };
    desktopWindow.lingerDesktop = { airgap: bridge };

    let consumerRenders = 0;
    function Consumer() {
      const state = useAirgap();
      consumerRenders += 1;
      return (
        <div>
          <span data-testid="airgap-enabled">{String(state.enabled)}</span>
          <span data-testid="airgap-unreachable">
            {String(state.hasUnreachableProcess)}
          </span>
          <span data-testid="airgap-enforcement">
            {JSON.stringify(state.enforcement)}
          </span>
          <AirgapCapsule tenantId="tenant_1" />
        </div>
      );
    }

    const view = render(
      <MemoryRouter>
        <AirgapProvider tenantId="tenant_1">
          <Consumer />
        </AirgapProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("airgap-enabled")).toHaveTextContent("true");
    expect(screen.getByTestId("airgap-unreachable")).toHaveTextContent("true");
    expect(screen.getByTestId("airgap-enforcement")).toHaveTextContent(
      JSON.stringify({
        desktop: "unreachable",
        daemon: "unreachable",
        teamhub: "unreachable",
        nodeServices: "unreachable",
      }),
    );

    fireEvent.click(screen.getByTestId("airgap-capsule-trigger"));
    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();
    expect(
      screen.getByTestId("airgap-unreachable-warning"),
    ).toBeInTheDocument();

    const rendersAfterNullEnforcement = consumerRenders;
    act(() => {
      onStateListener?.({
        enabled: true,
        blockedCount: 0,
        enforcement: null,
      });
    });
    expect(consumerRenders).toBe(rendersAfterNullEnforcement);

    // Pushing null or undefined payload preserves enabled: true and stays unreachable.
    act(() => {
      onStateListener?.(null);
      onStateListener?.(undefined);
    });
    expect(screen.getByTestId("airgap-enabled")).toHaveTextContent("true");
    expect(screen.getByTestId("airgap-unreachable")).toHaveTextContent("true");

    // Partial missing subfields and invalid strings degrade fail-closed per process.
    act(() => {
      onStateListener?.({
        enabled: true,
        blockedCount: 4,
        enforcement: {
          desktop: "active",
          daemon: "unexpected",
          teamhub: "active",
        },
      });
    });
    expect(screen.getByTestId("airgap-unreachable")).toHaveTextContent("true");
    expect(screen.getByTestId("airgap-enforcement")).toHaveTextContent(
      JSON.stringify({
        desktop: "active",
        daemon: "unreachable",
        teamhub: "active",
        nodeServices: "unreachable",
      }),
    );

    // Omitted enforcement object also degrades all four desktop processes to unreachable.
    act(() => {
      onStateListener?.({ enabled: true });
    });
    expect(screen.getByTestId("airgap-unreachable")).toHaveTextContent("true");
    expect(screen.getByTestId("airgap-enforcement")).toHaveTextContent(
      JSON.stringify({
        desktop: "unreachable",
        daemon: "unreachable",
        teamhub: "unreachable",
        nodeServices: "unreachable",
      }),
    );

    // Normal enforced payload clears the unreachable warning.
    act(() => {
      onStateListener?.({
        enabled: true,
        blockedCount: 2,
        enforcement: {
          desktop: "active",
          daemon: "active",
          teamhub: "active",
          nodeServices: "active",
        },
      });
    });
    expect(screen.getByTestId("airgap-unreachable")).toHaveTextContent("false");
    expect(
      screen.queryByTestId("airgap-unreachable-warning"),
    ).not.toBeInTheDocument();

    // Toggling when setEnabled returns enforcement: null degrades safely without throwing.
    await act(async () => {
      fireEvent.click(screen.getByTestId("airgap-popover-toggle"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bridge.setEnabled).toHaveBeenCalledWith(false, "topbar");
    expect(screen.getByTestId("airgap-enabled")).toHaveTextContent("false");
    expect(screen.getByTestId("airgap-unreachable")).toHaveTextContent("true");

    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
