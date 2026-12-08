import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import VoiceModeMiniWindow from "./voice-mode-mini-window";
import type { VoiceModeSession } from "./voice-mode-session";

// Covers commit 6da1dc729 (voice-mode-mini-window-width-clamping).

const mockSession: VoiceModeSession = {
  closing: false,
  entered: true,
  muted: false,
  prefix: { body: "", documentReferences: [], mentions: [] },
  sourceId: "source-1",
  startedAt: "2026-10-02T03:00:00.000Z",
  state: {
    flushing: false,
    microphoneActive: true,
    sending: false,
    status: "listening",
    text: "",
  },
  target: {
    accountId: "account-1",
    roomId: "room-voice",
    roomName: "General",
    tenantId: "tenant-1",
  },
};

vi.mock("../../room-queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  roomMessagesInfiniteQueryOptions: () => ({
    getNextPageParam: () => undefined,
    initialPageParam: undefined,
    queryFn: async () => ({ items: [] }),
    queryKey: ["voice-mini-window-prop", "messages"],
  }),
}));

vi.mock("../../runtime-status/use-room-run-statuses", () => ({
  useRoomRunStatusCollection: () => ({ items: [] }),
}));

vi.mock("./voice-mode-session", () => ({
  useOptionalVoiceModeSession: () => ({
    exit: vi.fn(),
    retry: vi.fn(),
    session: mockSession,
    setMuted: vi.fn(async () => undefined),
    setSoundOff: vi.fn(),
  }),
  useVoiceModeLevel: () => 0,
}));

describe("VoiceModeMiniWindow width clamping property invariants [6da1dc729]", () => {
  const originalInnerWidth = Object.getOwnPropertyDescriptor(
    window,
    "innerWidth",
  );

  afterEach(() => {
    cleanup();
    if (originalInnerWidth) {
      Object.defineProperty(window, "innerWidth", originalInnerWidth);
    }
  });

  it("always clamps floating window width to [0, min(360, max(0, viewportWidth - 32))] across viewport resizes", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();

    render(
      <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-voice/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceModeMiniWindow />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const windowEl = document.querySelector<HTMLElement>(
      "section[data-voice-window]",
    );
    expect(windowEl).not.toBeNull();

    const targetWidth = 360;
    const windowGap = 16;

    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: 0, max: 1600 }),
          fc.constantFrom(0, 10, 31, 32, 33, 200, 320, 391, 392, 393, 1280),
        ),
        (viewportWidth) => {
          act(() => {
            Object.defineProperty(window, "innerWidth", {
              configurable: true,
              value: viewportWidth,
              writable: true,
            });
            window.dispatchEvent(new Event("resize"));
          });

          const parsedWidth = Number.parseFloat(windowEl!.style.width);
          const maxAllowed = Math.max(0, viewportWidth - windowGap * 2);
          const expectedWidth = Math.min(targetWidth, maxAllowed);

          expect(parsedWidth).toBe(expectedWidth);
          expect(parsedWidth).toBeGreaterThanOrEqual(0);
          expect(parsedWidth).toBeLessThanOrEqual(targetWidth);
          expect(parsedWidth).toBeLessThanOrEqual(maxAllowed);
        },
      ),
      { numRuns: 40 },
    );
  });
});
