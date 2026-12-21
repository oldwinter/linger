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
import { resetDeveloperModeStoreForTest } from "../developer-mode-store";
import { DebugPanelDrawer } from "./debug-panel-drawer";

function TriggerOpener() {
  const dev = useDeveloperMode();
  return (
    <button
      onClick={() =>
        dev.openTraceTarget({
          id: "run-1",
          roomId: "room-1",
          messageId: "msg-1",
          runId: "run-1",
          agentName: "Research Analyst",
        })
      }
      type="button"
    >
      Open trace
    </button>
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

  it("renders Traces, Runtime & Health (with DevTools & roomDiagnostics toggle), and Events tabs", async () => {
    const openDevTools = vi.fn(async () => ({ ok: true as const }));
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
        getState: vi.fn(async () => ({
          enabled: true,
          cdpEnabled: true,
          cdpPort: 9222,
          savedCdpAddress: "127.0.0.1:9222",
          clientId: "client-desktop-1",
          cdpRuntime: {
            active: true,
            host: "127.0.0.1",
            port: 9222,
            address: "127.0.0.1:9222",
            source: "config",
            bindState: "listening",
          },
          restartRequired: false,
          devToolsAvailable: true,
        })),
        update: vi.fn(),
        onState: () => () => {},
        openDevTools,
      },
    };

    const getApi = vi.fn(async (path: string) => {
      if (path.includes("activities")) {
        return {
          data: {
            status: "available",
            provider_kind: "claude",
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
    });

    const mockClient = {
      api: { GET: getApi },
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

    fireEvent.click(screen.getByRole("button", { name: "Open trace" }));
    await waitFor(() => {
      expect(screen.getByTestId("developer-debug-panel")).toBeInTheDocument();
    });

    // Trace tab renders Prompt & instructions span from include_instructions=true.
    await waitFor(() => {
      expect(
        screen.getAllByText(/Prompt & instructions/i).length,
      ).toBeGreaterThanOrEqual(1);
    });
    expect(getApi).toHaveBeenCalledWith(
      "/v0/rooms/{roomId}/messages/{messageId}/activities",
      expect.objectContaining({
        params: expect.objectContaining({
          query: { include_instructions: true },
        }),
      }),
    );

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

    // Events & Errors tab renders local network activity.
    fireEvent.click(screen.getByRole("tab", { name: /Events & Errors/i }));
    await waitFor(() => {
      expect(screen.getByText("127.0.0.1")).toBeInTheDocument();
    });
  });
});
