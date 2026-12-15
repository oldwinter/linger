// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { VoiceModeSession } from "./voice-mode-session";

const mockExit = vi.fn();
const mockSetMuted = vi.fn(async () => undefined);
const mockSetSoundOff = vi.fn();
let mockSession: VoiceModeSession | undefined;

vi.mock("./voice-mode-session", () => ({
  useOptionalVoiceModeSession: () => ({
    session: mockSession,
    exit: mockExit,
    setMuted: mockSetMuted,
    setSoundOff: mockSetSoundOff,
  }),
}));

import VoiceCallShellCapsule from "./voice-call-shell-capsule";

function LocationEcho() {
  const location = useLocation();
  return <span data-testid="current-path">{location.pathname}</span>;
}

afterEach(() => {
  cleanup();
  mockSession = undefined;
  mockExit.mockReset();
  mockSetMuted.mockReset();
  mockSetSoundOff.mockReset();
});

describe("VoiceCallShellCapsule", () => {
  it("shows Return to call when browsing another room, navigates back on click, and wires mute and hang up", () => {
    mockSession = {
      closing: false,
      entered: true,
      muted: false,
      prefix: { body: "", documentReferences: [], mentions: [] },
      sourceId: "call-1",
      startedAt: new Date(Date.now() - 65_000).toISOString(),
      state: {
        status: "listening",
        text: "",
        sending: false,
        flushing: false,
        microphoneActive: true,
      },
      target: {
        accountId: "acc-1",
        roomId: "room-voice-call",
        roomName: "Another Me",
        tenantId: "tenant-northstar",
        recipient: {
          id: "agent-another-me",
          tenant_id: "tenant-northstar",
          kind: "agent",
          display_name: "Another Me",
        },
      },
    };

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-other/chat"]}
          >
            <VoiceCallShellCapsule anotherMeActorId="agent-another-me" />
            <Routes>
              <Route
                element={<LocationEcho />}
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("voice-call-shell-capsule")).toBeVisible();
    expect(screen.getByTestId("voice-call-capsule-duration")).toHaveTextContent(
      /01:0[456]/,
    );

    // Mute and hang-up controls invoke the live voice session API.
    fireEvent.click(screen.getByTestId("voice-call-capsule-mute"));
    expect(mockSetMuted).toHaveBeenCalledWith(true);

    // Return to call navigates back to the call's room and hides the Return button.
    fireEvent.click(screen.getByTestId("voice-call-return-button"));
    expect(screen.getByTestId("current-path")).toHaveTextContent(
      "/t/tenant-northstar/rooms/room-voice-call/chat",
    );
    expect(screen.queryByTestId("voice-call-return-button")).toBeNull();

    fireEvent.click(screen.getByTestId("voice-call-capsule-hangup"));
    expect(mockExit).toHaveBeenCalledTimes(1);
  });
});
