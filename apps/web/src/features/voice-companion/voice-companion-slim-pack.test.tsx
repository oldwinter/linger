// @vitest-environment jsdom
import { requestUrlText } from "@linger/service-kit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { createVoiceCompanionClient } from "./api";
import {
  resetMeetingCoachEnabledForTest,
  setMeetingCoachEnabled,
} from "./meeting-coach-toggle";
import { VoiceCompanionPage } from "./voice-companion-page";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  setMeetingCoachEnabled(false);
  resetMeetingCoachEnabledForTest();
  setExperimentalFeatureEnabled(
    "acc-slim-voice",
    "voice-companion-bot-fm",
    false,
  );
  vi.restoreAllMocks();
});

describe("VoiceCompanionPage Slim build optional Voice Pack guidance (#1286)", () => {
  it("renders localized non-alarm Voice Pack guidance in zh-CN on 503 VOICE_COMPANION_UNAVAILABLE and hides header unavailable badge on Bot FM / World Radio", async () => {
    await setLanguage("zh-CN");
    setExperimentalFeatureEnabled(
      "acc-slim-voice",
      "voice-companion-bot-fm",
      true,
    );

    const slimFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: "VOICE_COMPANION_UNAVAILABLE",
            message:
              "Offline Voice Companion worker is starting or unavailable",
          },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    });
    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: slimFetch,
    });
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ExperimentalFeaturesProvider accountId="acc-slim-voice">
            <MemoryRouter initialEntries={["/t/tenant-northstar/briefing"]}>
              <Routes>
                <Route
                  element={
                    <VoiceCompanionPage client={client} scope="slim-pack-zh" />
                  }
                  path="/t/:tenantId/briefing"
                />
              </Routes>
            </MemoryRouter>
          </ExperimentalFeaturesProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Calm non-alarm guidance card renders in zh-CN; raw English backend message never leaks.
    const guidanceCard = await screen.findByTestId("voice-pack-guidance-card");
    expect(guidanceCard).toBeVisible();
    expect(guidanceCard).toHaveTextContent(
      zhCN.voiceCompanion.voicePackGuidanceTitle,
    );
    expect(guidanceCard).toHaveTextContent(
      zhCN.voiceCompanion.voicePackGuidanceBody,
    );
    expect(
      screen.queryByText(/Offline Voice Companion worker is starting/i),
    ).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    // 2. Settings links point to Voice and Core Modules settings.
    expect(
      screen.getByTestId("voice-pack-open-voice-settings"),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/voice");
    expect(screen.getByTestId("voice-pack-open-core-modules")).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/modules",
    );

    // 3. Header shows calm neutral optional-pack pill on Commute Briefing, NOT red danger badge.
    expect(screen.getByTestId("voice-pack-optional-badge")).toHaveTextContent(
      zhCN.voiceCompanion.voicePackOptionalBadge,
    );
    expect(
      screen.queryByText(zhCN.voiceCompanion.serviceUnavailableBadge),
    ).toBeNull();

    // 4. Switching to Bot FM via quick button removes the unavailable badge from header.
    fireEvent.click(screen.getByTestId("voice-pack-switch-bot-fm"));
    expect(await screen.findByText(zhCN.botFm.controlsHeading)).toBeVisible();
    expect(screen.queryByTestId("voice-pack-optional-badge")).toBeNull();
    expect(
      screen.queryByText(zhCN.voiceCompanion.serviceUnavailableBadge),
    ).toBeNull();
    expect(screen.getByTestId("local-only-privacy-badge")).toBeVisible();

    // 5. Switching to World Radio tab also keeps header clean without unavailable badge.
    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.voiceCompanion.tabWorldRadio }),
    );
    expect(await screen.findByTestId("world-radio-stage")).toBeVisible();
    expect(screen.queryByTestId("voice-pack-optional-badge")).toBeNull();
    expect(
      screen.queryByText(zhCN.voiceCompanion.serviceUnavailableBadge),
    ).toBeNull();
    expect(screen.getByTestId("local-only-privacy-badge")).toBeVisible();
  });

  it("never flashes CommutePodcastPlayer or listening state when toggling Meeting Coach on 503 and keeps guidance panel consistent across all 4 tabs (#1772)", async () => {
    await setLanguage("zh-CN");
    setExperimentalFeatureEnabled(
      "acc-slim-voice",
      "voice-companion-bot-fm",
      true,
    );

    const makeUnavailableResponse = () =>
      new Response(
        JSON.stringify({
          error: {
            code: "VOICE_COMPANION_UNAVAILABLE",
            message:
              "Offline Voice Companion worker is starting or unavailable",
          },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );

    let resolveCoachRequest: ((res: Response) => void) | null = null;
    const slimFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname.endsWith("/meeting-coach/state")) {
        return await new Promise<Response>((resolve) => {
          resolveCoachRequest = resolve;
        });
      }
      return makeUnavailableResponse();
    });

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: slimFetch,
    });
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ExperimentalFeaturesProvider accountId="acc-slim-voice">
            <MemoryRouter initialEntries={["/t/tenant-northstar/briefing"]}>
              <Routes>
                <Route
                  element={
                    <VoiceCompanionPage
                      client={client}
                      scope="slim-pack-coach-race"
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

    // Wait for initial briefing 503 guidance card to settle.
    expect(await screen.findByTestId("voice-pack-guidance-card")).toBeVisible();
    const coachToggle = screen.getByRole("button", {
      name: zhCN.voiceCompanion.tabMeetingCoach,
    });
    expect(coachToggle).toHaveAttribute("aria-pressed", "false");

    // Click Meeting Coach while coachQuery is still in-flight (pending).
    fireEvent.click(coachToggle);
    expect(coachToggle).toHaveAttribute("aria-pressed", "true");

    // Must NEVER flash unlocked CommutePodcastPlayer, green privacy badge, or fake "listening quietly" sidebar.
    expect(screen.getByTestId("voice-pack-guidance-card")).toBeVisible();
    expect(screen.getByTestId("voice-pack-optional-badge")).toBeVisible();
    expect(screen.queryByTestId("local-only-privacy-badge")).toBeNull();
    expect(
      screen.queryByText(zhCN.voiceCompanion.briefingEmptyTitle),
    ).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: zhCN.voiceCompanion.generateBriefing,
      }),
    ).toBeNull();
    expect(screen.queryByText(zhCN.voiceCompanion.coachEmptyTitle)).toBeNull();

    // Meeting Coach optional-pack guidance sidebar is immediately visible with settings links.
    const coachGuidance = screen.getByTestId(
      "meeting-coach-voice-pack-guidance",
    );
    expect(coachGuidance).toBeVisible();
    expect(coachGuidance).toHaveTextContent(
      zhCN.voiceCompanion.coachVoicePackGuidanceBody,
    );
    expect(
      screen.getByTestId("meeting-coach-open-voice-settings"),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/voice");
    expect(
      screen.getByTestId("meeting-coach-open-core-modules"),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/modules");

    // Now settle coachQuery with 503: sidebar must remain visible (never swallowed while button stays pressed).
    expect(resolveCoachRequest).not.toBeNull();
    await act(async () => {
      resolveCoachRequest!(makeUnavailableResponse());
    });
    expect(coachToggle).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("meeting-coach-voice-pack-guidance"),
    ).toBeVisible();
    expect(screen.getByTestId("voice-pack-guidance-card")).toBeVisible();
    expect(screen.queryByText(zhCN.voiceCompanion.coachEmptyTitle)).toBeNull();

    // Switching across Voice Studio, Bot FM, and World Radio keeps pressed state aligned with visible guidance panel.
    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.voiceCompanion.tabVoiceStudio }),
    );
    expect(screen.getByTestId("voice-pack-guidance-card")).toBeVisible();
    expect(
      screen.getByTestId("meeting-coach-voice-pack-guidance"),
    ).toBeVisible();
    expect(screen.getByTestId("voice-pack-optional-badge")).toBeVisible();

    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.voiceCompanion.tabBotFm }),
    );
    expect(await screen.findByText(zhCN.botFm.controlsHeading)).toBeVisible();
    expect(coachToggle).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("meeting-coach-voice-pack-guidance"),
    ).toBeVisible();
    expect(screen.queryByText(zhCN.voiceCompanion.coachEmptyTitle)).toBeNull();

    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.voiceCompanion.tabWorldRadio }),
    );
    expect(await screen.findByTestId("world-radio-stage")).toBeVisible();
    expect(coachToggle).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("meeting-coach-voice-pack-guidance"),
    ).toBeVisible();

    // Toggling Meeting Coach off cleanly dismisses the guidance panel.
    fireEvent.click(coachToggle);
    expect(coachToggle).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.queryByTestId("meeting-coach-voice-pack-guidance"),
    ).toBeNull();
  });
});
