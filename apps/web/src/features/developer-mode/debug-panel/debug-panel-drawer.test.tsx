import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  roomDiagnosticsEnabled,
  setRoomDiagnosticsEnabledForTest,
} from "@/lib/room-diagnostics";

import {
  DeveloperModeProvider,
  useDeveloperMode,
} from "../developer-mode-context";
import { DeveloperDebugPanelHost } from "../developer-mode-host";
import { resetDeveloperModeStoreForTest } from "../developer-mode-store";
import { DebugPanelDrawer } from "./debug-panel-drawer";

function TriggerOpener({
  runId = "run-1",
  messageId = "msg-1",
}: {
  readonly runId?: string | null;
  readonly messageId?: string;
}) {
  const dev = useDeveloperMode();
  const normalizedRunId = runId === null ? undefined : runId;
  return (
    <div>
      <button
        onClick={() =>
          dev.openTraceTarget({
            id: normalizedRunId ?? messageId,
            roomId: "room-1",
            messageId,
            ...(normalizedRunId ? { runId: normalizedRunId } : {}),
            agentName: "Research Analyst",
          })
        }
        type="button"
      >
        Open trace
      </button>
      <button onClick={() => void dev.setEnabled(false)} type="button">
        Disable dev mode
      </button>
    </div>
  );
}

describe("DebugPanelDrawer", () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    resetDeveloperModeStoreForTest();
    setRoomDiagnosticsEnabledForTest(undefined);
  });

  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    resetDeveloperModeStoreForTest();
    setRoomDiagnosticsEnabledForTest(undefined);
  });

  it("loads room runs via listRoomRunStatuses, renders all 3 tabs, ignores IME Escape, and unmounts when Developer Mode is disabled (P1-5, P1-7, P1-9, P2-4)", async () => {
    const openDevTools = vi.fn(async () => ({ ok: true as const }));
    const listeners = new Set<(next: unknown) => void>();
    const devState = {
      enabled: true,
      cdpEnabled: true,
      cdpPort: 9222,
      savedCdpAddress: "127.0.0.1:9222",
      clientId: "client-desktop-1",
      cdpRuntime: {
        active: true,
        host: "127.0.0.1" as const,
        port: 9222,
        address: "127.0.0.1:9222",
        source: "config" as const,
        bindState: "listening" as const,
      },
      restartRequired: false,
      devToolsAvailable: true,
    };

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      about: {
        getInfo: vi.fn(async () => ({
          shellVersion: "0.16.20",
          appVersion: "0.16.20",
          electronVersion: "44.7.2",
          chromeVersion: "136.0.0.0",
          nodeVersion: "24.1.0",
          serverUrl: "http://127.0.0.1:4321",
          serverMode: "local",
          daemonRuntime: "ready",
          daemonBridge: "connected",
          activeOperations: 1,
        })),
      },
      developerMode: {
        getState: vi.fn(async () => ({ ...devState })),
        update: vi.fn(async (patch: { enabled?: boolean }) => {
          Object.assign(devState, patch);
          for (const fn of listeners) fn({ ...devState });
          return { ...devState };
        }),
        onState: (cb: (next: unknown) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        openDevTools,
      },
    };

    const getApi = vi.fn(
      async (path: string, opts?: { signal?: AbortSignal }) => {
        expect(opts?.signal).toBeInstanceOf(AbortSignal);
        if (path.includes("activities")) {
          return {
            data: {
              status: "available",
              provider_kind: "claude",
              run_id: "run-1",
              has_native_turn: true,
              truncated: false,
              instructions: {
                status: "available",
                source: "claude_transcript",
                blocks: [
                  {
                    record_ordinal: 0,
                    record_type: "system_prompt",
                    field: "system",
                    text: "You are Research Analyst.",
                  },
                ],
              },
              records: [],
            },
          };
        }
        if (path.includes("runtime-presentation-events")) {
          return {
            data: {
              has_more: false,
              published_through_ordinal: "1",
              items: [
                {
                  event_ordinal: "1",
                  segment_id: "seg-1",
                  created_at: "2026-12-21T09:00:00Z",
                  event: {
                    type: "status.changed",
                    status: "stopped",
                    outcome: "completed",
                  },
                },
              ],
            },
          };
        }
        if (path.includes("network-activity")) {
          return {
            data: {
              events: [
                {
                  id: "ev-1",
                  at: Date.now(),
                  target: "127.0.0.1",
                  boundary: "local",
                  source: "model",
                  kind: "inference",
                  state: "complete",
                },
              ],
            },
          };
        }
        return { data: { items: [] } };
      },
    );

    const listRoomRunStatuses = vi.fn(async () => ({
      items: [
        {
          id: "run-fail-1",
          run_id: "run-fail-1",
          room_id: "room-1",
          status: "aborted",
          agent: { id: "a1", display_name: "Builder", kind: "agent" },
          failure: { code: "MODEL_TIMEOUT", detail: "Timed out" },
          created_at: "2026-12-21T09:00:00Z",
          updated_at: "2026-12-21T09:00:05Z",
          event_ordinal: "1",
          replied: false,
        },
      ],
    }));

    const mockClient = {
      api: { GET: getApi },
      listRoomRunStatuses,
      listRoomRuntimePresentationRuns: vi.fn(async () => ({ items: [] })),
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: mockClient } as unknown as never}
        >
          <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-1/chat"]}>
            <Routes>
              <Route
                element={
                  <DeveloperModeProvider>
                    <TriggerOpener />
                    <DebugPanelDrawer />
                  </DeveloperModeProvider>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const openBtn = screen.getByRole("button", { name: "Open trace" });
    await waitFor(() => {
      expect(openBtn).toBeEnabled();
    });
    // Wait until Desktop IPC getState resolves enabled=true.
    await waitFor(async () => {
      fireEvent.click(openBtn);
      expect(screen.getByTestId("developer-debug-panel")).toBeInTheDocument();
    });

    // P1-5 & P1-6: Uses listRoomRunStatuses with AbortSignal.
    await waitFor(() => {
      expect(listRoomRunStatuses).toHaveBeenCalledWith("room-1", {
        signal: expect.any(AbortSignal),
      });
    });

    // Trace tab renders Prompt span from include_instructions=true.
    await waitFor(() => {
      expect(
        screen.getAllByText(/Prompt \(1\)/i).length,
      ).toBeGreaterThanOrEqual(1);
    });
    expect(getApi).toHaveBeenCalledWith(
      "/v0/rooms/{roomId}/messages/{messageId}/activities",
      expect.objectContaining({
        params: expect.objectContaining({
          query: { include_instructions: true },
        }),
        signal: expect.any(AbortSignal),
      }),
    );

    // P2-4: Escape during IME composition must NOT close drawer.
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(screen.getByTestId("developer-debug-panel")).toBeInTheDocument();

    // Runtime & Health tab: Open DevTools and toggle roomDiagnostics.
    fireEvent.click(screen.getByRole("tab", { name: /Runtime & Health/i }));
    await waitFor(() => {
      expect(screen.getByText("client-desktop-1")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("developer-debug-open-devtools"));
    await waitFor(() => {
      expect(openDevTools).toHaveBeenCalledTimes(1);
    });

    const diagSwitch = screen.getByTestId(
      "developer-debug-room-diagnostics-toggle",
    );
    expect(roomDiagnosticsEnabled()).toBe(false);
    fireEvent.click(diagSwitch);
    expect(roomDiagnosticsEnabled()).toBe(true);

    // Events & Errors tab renders failed room runs from listRoomRunStatuses + network activity.
    fireEvent.click(screen.getByRole("tab", { name: /Events & Errors/i }));
    await waitFor(() => {
      expect(screen.getByText("MODEL_TIMEOUT")).toBeInTheDocument();
      expect(screen.getByText("127.0.0.1")).toBeInTheDocument();
    });

    // P1-9: Turning Developer Mode OFF immediately closes and unmounts drawer.
    fireEvent.click(screen.getByRole("button", { name: "Disable dev mode" }));
    await waitFor(() => {
      expect(
        screen.queryByTestId("developer-debug-panel"),
      ).not.toBeInTheDocument();
    });
  });

  it("never splices an unrelated active Run B onto Message A and surfaces roomRuns error state (P1-5, P1-6)", async () => {
    window.localStorage.setItem(
      "linger.developerMode.v1",
      JSON.stringify({ version: 1, enabled: true }),
    );
    const getApi = vi.fn(async (path: string) => {
      if (path.includes("activities")) {
        return {
          data: {
            status: "available",
            provider_kind: "claude",
            has_native_turn: true,
            truncated: false,
            records: [],
          },
        };
      }
      if (path.includes("runtime-presentation-events")) {
        throw new Error("Should not fetch events for ambiguous active run");
      }
      return { data: { items: [] } };
    });

    const mockClient = {
      api: { GET: getApi },
      listRoomRunStatuses: vi.fn(async () => {
        throw new Error("boom");
      }),
      // Returns two active runs without server run_id -> must NOT blindly pick items.at(-1)!
      listRoomRuntimePresentationRuns: vi.fn(async () => ({
        items: [
          { run_id: "run-active-A", room_id: "room-1", status: "active" },
          { run_id: "run-active-B", room_id: "room-1", status: "active" },
        ],
      })),
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: mockClient } as unknown as never}
        >
          <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-1/chat"]}>
            <Routes>
              <Route
                element={
                  <DeveloperModeProvider>
                    <TriggerOpener messageId="msg-A" runId={null} />
                    <DeveloperDebugPanelHost />
                  </DeveloperModeProvider>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open trace" }));
    await waitFor(() => {
      expect(
        screen.getByTestId("developer-debug-runs-error"),
      ).toBeInTheDocument();
      expect(
        screen.getByText(
          /Exact run presentation events could not be confirmed/i,
        ),
      ).toBeInTheDocument();
    });
    expect(
      getApi.mock.calls.some(([p]) =>
        String(p).includes("runtime-presentation-events"),
      ),
    ).toBe(false);
  });

  it("ignores stale/unverified runId while Message A activities are pending and strictly uses authoritative run_id once returned (P1-4)", async () => {
    window.localStorage.setItem(
      "linger.developerMode.v1",
      JSON.stringify({ version: 1, enabled: true }),
    );
    let resolveActivities: ((value: unknown) => void) | undefined;
    const activitiesPromise = new Promise((resolve) => {
      resolveActivities = resolve;
    });
    const fetchedEventRunIds: string[] = [];

    const getApi = vi.fn(
      async (
        path: string,
        opts?: { params?: { path?: { runId?: string } } },
      ) => {
        if (path.includes("/messages/{messageId}/activities")) {
          return { data: await activitiesPromise };
        }
        if (path.includes("runtime-presentation-events")) {
          if (opts?.params?.path?.runId) {
            fetchedEventRunIds.push(opts.params.path.runId);
          }
          return {
            data: {
              has_more: false,
              published_through_ordinal: "1",
              items: [
                {
                  event_ordinal: "1",
                  segment_id: "seg-A",
                  created_at: "2026-12-21T09:00:00Z",
                  event: {
                    type: "status.changed",
                    status: "stopped",
                    outcome: "completed",
                  },
                },
              ],
            },
          };
        }
        return { data: { items: [] } };
      },
    );

    const mockClient = {
      api: { GET: getApi },
      listRoomRunStatuses: vi.fn(async () => ({
        items: [
          {
            id: "run-active-B",
            run_id: "run-active-B",
            room_id: "room-1",
            status: "active",
          },
        ],
      })),
      listRoomRuntimePresentationRuns: vi.fn(async () => ({
        items: [
          {
            id: "run-active-B",
            run_id: "run-active-B",
            room_id: "room-1",
            status: "active",
          },
        ],
      })),
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: mockClient } as unknown as never}
        >
          <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-1/chat"]}>
            <Routes>
              <Route
                element={
                  <DeveloperModeProvider>
                    {/* Even if caller passed stale run-active-B, activityLog.run_id must win! */}
                    <TriggerOpener messageId="msg-A" runId="run-active-B" />
                    <DebugPanelDrawer />
                  </DeveloperModeProvider>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open trace" }));
    await waitFor(() => {
      expect(mockClient.listRoomRunStatuses).toHaveBeenCalled();
    });

    // While activities is pending, Run B must NOT be fetched or bound.
    expect(fetchedEventRunIds).toEqual([]);

    // Resolve Message A with authoritative run_id = "run-A".
    resolveActivities?.({
      status: "available",
      provider_kind: "codex",
      run_id: "run-A",
      has_native_turn: true,
      truncated: false,
      records: [],
    });

    await waitFor(() => {
      expect(fetchedEventRunIds).toEqual(["run-A"]);
    });
    expect(fetchedEventRunIds).not.toContain("run-active-B");
  });

  it("stops polling immediately after terminal stopped event and aborts in-flight fallback/list queries on unmount (P1-6)", async () => {
    window.localStorage.setItem(
      "linger.developerMode.v1",
      JSON.stringify({ version: 1, enabled: true }),
    );

    let eventCallCount = 0;
    const getApi = vi.fn(async (path: string) => {
      if (path.includes("activities")) {
        return {
          data: {
            status: "available",
            provider_kind: "codex",
            run_id: "run-poll-1",
            has_native_turn: true,
            truncated: false,
            records: [],
          },
        };
      }
      if (path.includes("runtime-presentation-events")) {
        eventCallCount += 1;
        // First response: still active; second response: terminal stopped!
        return {
          data: {
            has_more: false,
            published_through_ordinal: "1",
            items:
              eventCallCount === 1
                ? [
                    {
                      event_ordinal: "1",
                      segment_id: "seg-1",
                      created_at: "2026-12-21T09:00:00Z",
                      event: {
                        type: "status.changed",
                        status: "working",
                      },
                    },
                  ]
                : [
                    {
                      event_ordinal: "1",
                      segment_id: "seg-1",
                      created_at: "2026-12-21T09:00:00Z",
                      event: {
                        type: "status.changed",
                        status: "stopped",
                        outcome: "completed",
                      },
                    },
                  ],
          },
        };
      }
      return { data: { items: [] } };
    });

    // Stale room list keeps status="active" to prove stopped event STILL stops polling!
    const listRoomRunStatuses = vi.fn(async () => ({
      items: [
        {
          id: "run-poll-1",
          run_id: "run-poll-1",
          room_id: "room-1",
          status: "active",
        },
      ],
    }));
    const listRoomRuntimePresentationRuns = vi.fn(async () => ({
      items: [
        {
          id: "run-poll-1",
          run_id: "run-poll-1",
          room_id: "room-1",
          status: "active",
        },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={
            {
              client: {
                api: { GET: getApi },
                listRoomRunStatuses,
                listRoomRuntimePresentationRuns,
              },
            } as unknown as never
          }
        >
          <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-1/chat"]}>
            <Routes>
              <Route
                element={
                  <DeveloperModeProvider>
                    <TriggerOpener messageId="msg-poll-1" runId={null} />
                    <DebugPanelDrawer />
                  </DeveloperModeProvider>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open trace" }));

    // Wait for first poll + second poll returning stopped event.
    await waitFor(
      () => {
        expect(eventCallCount).toBe(2);
      },
      { timeout: 3_500 },
    );

    // Wait longer than one 1.5s poll cycle: count must NOT increase once stopped!
    await new Promise((resolve) => setTimeout(resolve, 1_900));
    expect(eventCallCount).toBe(2);
    unmount();

    // Part 2: Verify AbortSignal cancels in-flight fallback query immediately on unmount.
    let fallbackSignal: AbortSignal | undefined;
    let roomRunsSignal: AbortSignal | undefined;
    const abortTestClient = {
      api: {
        GET: vi.fn(async (path: string) => {
          if (path.includes("activities")) {
            return {
              data: {
                status: "available",
                provider_kind: "codex",
                has_native_turn: true,
                truncated: false,
                records: [],
              },
            };
          }
          return { data: { items: [] } };
        }),
      },
      listRoomRunStatuses: vi.fn(
        (_roomId: string, opts?: { signal?: AbortSignal }) => {
          roomRunsSignal = opts?.signal;
          return new Promise(() => {});
        },
      ),
      listRoomRuntimePresentationRuns: vi.fn(
        (
          _roomId: string,
          _messageIds: readonly string[],
          _runId?: string,
          opts?: { signal?: AbortSignal },
        ) => {
          fallbackSignal = opts?.signal;
          return new Promise(() => {});
        },
      ),
    };

    const queryClient2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view2 = render(
      <QueryClientProvider client={queryClient2}>
        <TeamHubRuntimeProvider
          runtime={{ client: abortTestClient } as unknown as never}
        >
          <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-1/chat"]}>
            <Routes>
              <Route
                element={
                  <DeveloperModeProvider>
                    <TriggerOpener messageId="msg-abort-1" runId={null} />
                    <DebugPanelDrawer />
                  </DeveloperModeProvider>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open trace" }));
    await waitFor(() => {
      expect(fallbackSignal).toBeInstanceOf(AbortSignal);
      expect(roomRunsSignal).toBeInstanceOf(AbortSignal);
    });
    expect(fallbackSignal?.aborted).toBe(false);
    expect(roomRunsSignal?.aborted).toBe(false);

    view2.unmount();
    expect(fallbackSignal?.aborted).toBe(true);
    expect(roomRunsSignal?.aborted).toBe(true);
  });
});
