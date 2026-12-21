import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { memo } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { setWorldRadioAudioEngineFactoryForTest } from "./store";
import type { WorldRadioGlobeProps } from "./world-radio-globe";

let globeRenderCount = 0;

vi.mock("./world-radio-globe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./world-radio-globe")>();
  const ActualGlobe = actual.WorldRadioGlobe;
  const SpyGlobe = memo(function SpyWorldRadioGlobe(
    props: WorldRadioGlobeProps,
  ) {
    globeRenderCount += 1;
    return <ActualGlobe {...props} />;
  });
  return {
    ...actual,
    WorldRadioGlobe: SpyGlobe,
  };
});

import { WorldRadioPage } from "./world-radio-page";

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("WorldRadioPage 1 Hz clock isolation & memoized WorldRadioGlobe (C-26)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00.000Z"));
    globeRenderCount = 0;
    setDocumentHidden(false);
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    setWorldRadioAudioEngineFactoryForTest(
      () =>
        ({
          addListener: () => () => undefined,
          dispose: () => undefined,
          getBufferFillRatio: () => 0,
          getRecentPcmWindow: () => null,
          getStatus: () => "idle",
          isMuted: () => false,
          play: async () => undefined,
          playDetentClick: () => undefined,
          playStaticBurst: () => undefined,
          setMuted: () => undefined,
          stop: () => undefined,
        }) as unknown as ReturnType<
          NonNullable<
            Parameters<typeof setWorldRadioAudioEngineFactoryForTest>[0]
          >
        >,
    );
  });

  afterEach(() => {
    setDocumentHidden(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps WorldRadioGlobe render count at 1 across 5s of break countdown ticks and pauses countdown while hidden", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/radio?break=5"]}>
            <Routes>
              <Route element={<WorldRadioPage />} path="/t/:tenantId/radio" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Let initial mount + catalog load + ?break=5 effect settle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    // Reset counter right after initial mount settles, then verify 5 individual
    // 1 Hz countdown ticks trigger ZERO re-renders of WorldRadioGlobe (stays 1).
    const settledGlobeRenders = globeRenderCount;
    expect(settledGlobeRenders).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/05:00/u)).toBeVisible();

    for (let sec = 1; sec <= 5; sec += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }

    expect(screen.getByText(/04:55/u)).toBeVisible();
    expect(globeRenderCount - settledGlobeRenders).toBe(0);

    // Hide the document: countdown leaf stops ticking while hidden.
    act(() => {
      setDocumentHidden(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByText(/04:55/u)).toBeVisible();
    expect(globeRenderCount - settledGlobeRenders).toBe(0);

    // Unhide the document: countdown catches up immediately to 04:50.
    act(() => {
      setDocumentHidden(false);
    });
    expect(screen.getByText(/04:50/u)).toBeVisible();
    expect(globeRenderCount - settledGlobeRenders).toBe(0);

    view.unmount();
  });
});
