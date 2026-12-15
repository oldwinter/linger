import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BotFmMiniBar } from "@/features/bot-fm/bot-fm-mini-bar";
import {
  getBotFmState,
  notifyWorldRadioPlaybackActive,
  resetBotFmForTest,
} from "@/features/bot-fm/store";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { createVoiceCompanionClient } from "./api";
import {
  resetMeetingCoachEnabledForTest,
  setMeetingCoachEnabled,
} from "./meeting-coach-toggle";
import { BriefingRoutePage } from "./voice-companion-page";

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  setMeetingCoachEnabled(false);
  resetMeetingCoachEnabledForTest();
  setExperimentalFeatureEnabled(
    "acc_radio_layout",
    "voice-companion-bot-fm",
    false,
  );
  resetBotFmForTest();
  vi.restoreAllMocks();
});

describe("Briefing World Radio responsive layout (#1156)", () => {
  it("renders all 4 /briefing workspace tabs with responsive non-overflowing grid layout in en, zh-CN, and error states", async () => {
    setExperimentalFeatureEnabled(
      "acc_radio_layout",
      "voice-companion-bot-fm",
      true,
    );

    const okClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: vi.fn<typeof fetch>(async () => {
        return new Response(
          JSON.stringify({
            error: { code: "NOT_FOUND", message: "No briefing yet" },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }),
    });
    const runtime = createTestTeamHubRuntime();

    const enView = render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ExperimentalFeaturesProvider accountId="acc_radio_layout">
            <MemoryRouter initialEntries={["/t/tenant-a/briefing"]}>
              <Routes>
                <Route
                  element={
                    <BriefingRoutePage
                      client={okClient}
                      scope="briefing-layout-en"
                    />
                  }
                  path="/t/:tenantId/briefing"
                />
              </Routes>
            </MemoryRouter>
          </ExperimentalFeaturesProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const tablist = await screen.findByRole("tablist");
    expect(tablist).toHaveClass(
      "grid",
      "w-full",
      "grid-cols-2",
      "sm:inline-flex",
      "sm:w-fit",
      "sm:flex-wrap",
    );
    expect(tablist).not.toHaveClass("overflow-x-auto");
    expect(screen.getAllByRole("tab").map((el) => el.textContent)).toEqual([
      "Commute Briefing",
      "Bot FM",
      "Voice Studio",
      "World Radio",
    ]);

    // Switching to World Radio mounts the embedded stage and updates the header privacy badge truthfully (#1477).
    fireEvent.click(screen.getByRole("tab", { name: "World Radio" }));
    const stage = await screen.findByTestId("world-radio-stage");
    expect(stage).toHaveClass("wr-stage", "wr-stage--embedded");
    expect(screen.getByTestId("local-only-privacy-badge")).toHaveTextContent(
      "Receive-only stream — Zero cloud upload",
    );
    expect(
      screen.getByTestId("local-only-privacy-badge"),
    ).not.toHaveTextContent("100% Local Audio");
    expect(screen.getByTestId("world-radio-roam-next")).toBeVisible();
    expect(
      screen.getByRole("button", { name: /station to favorites/i }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /audio/i })).toBeVisible();
    expect(screen.getAllByRole("radio").length).toBeGreaterThanOrEqual(5);
    enView.unmount();

    // zh-CN error fallback keeps the same responsive 4-tab layout so World Radio stays reachable.
    await setLanguage("zh-CN");
    const errClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: vi.fn<typeof fetch>(async () => {
        return new Response(
          JSON.stringify({
            error: { code: "INTERNAL", message: "Backend down" },
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }),
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ExperimentalFeaturesProvider accountId="acc_radio_layout">
            <MemoryRouter initialEntries={["/t/tenant-a/briefing"]}>
              <Routes>
                <Route
                  element={
                    <BriefingRoutePage
                      client={errClient}
                      scope="briefing-layout-zh-err"
                    />
                  }
                  path="/t/:tenantId/briefing"
                />
              </Routes>
            </MemoryRouter>
          </ExperimentalFeaturesProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const errTablist = await screen.findByRole("tablist");
    expect(errTablist).toHaveClass(
      "grid",
      "w-full",
      "grid-cols-2",
      "sm:inline-flex",
      "sm:flex-wrap",
    );
    expect(errTablist).not.toHaveClass("overflow-x-auto");
    expect(
      screen.getByRole("tab", { name: zhCN.voiceCompanion.tabWorldRadio }),
    ).toBeVisible();
  });

  it("keeps World Radio tab and BotFmMiniBar usable in Simple Mode when voice-companion-bot-fm Lab is enabled (#1200)", async () => {
    setExperimentalFeatureEnabled(
      "acc_radio_layout",
      "voice-companion-bot-fm",
      true,
    );
    notifyWorldRadioPlaybackActive(true);

    const okClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: vi.fn<typeof fetch>(async () => {
        return new Response(
          JSON.stringify({
            error: { code: "NOT_FOUND", message: "No briefing yet" },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }),
    });
    const runtime = createTestTeamHubRuntime();
    const simpleModeValue = {
      ComposerTools: () => null,
      Invitation: () => null,
      busy: false,
      choose: vi.fn(),
      completed: vi.fn(),
      createRoom: vi.fn(),
      direct: true,
      explore: vi.fn(),
      inChat: true,
      invitation: undefined,
      invite: vi.fn(),
      markExplored: vi.fn(),
      openActions: vi.fn(),
      openSearch: vi.fn(),
      openSettings: vi.fn(),
      pending: 0,
      preview: false,
      reason: undefined,
      request: undefined,
      returnToChat: vi.fn(),
      rooms: [],
      setRequest: vi.fn(),
      showExplore: false,
      simple: true,
    };

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext value={simpleModeValue}>
            <ExperimentalFeaturesProvider accountId="acc_radio_layout">
              <MemoryRouter
                initialEntries={["/t/tenant-a/briefing?tab=world-radio"]}
              >
                <Routes>
                  <Route
                    element={
                      <>
                        <BriefingRoutePage
                          client={okClient}
                          scope="briefing-simple-mode"
                        />
                        <BotFmMiniBar tenantId="tenant-a" />
                      </>
                    }
                    path="/t/:tenantId/briefing"
                  />
                </Routes>
              </MemoryRouter>
            </ExperimentalFeaturesProvider>
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("tab", { name: "World Radio" }),
    ).toHaveAttribute("aria-selected", "true");
    await waitFor(() => {
      expect(screen.getByTestId("world-radio-stage")).toBeVisible();
      expect(screen.getByTestId("bot-fm-mini-bar")).toBeVisible();
    });
    expect(getBotFmState().worldRadioActive).toBe(true);
  });
});
