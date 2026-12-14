// @vitest-environment jsdom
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

import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { createVoiceCompanionClient } from "./api";
import { VoiceCompanionPage } from "./voice-companion-page";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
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
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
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
    await waitFor(() =>
      expect(screen.queryByTestId("voice-pack-optional-badge")).toBeNull(),
    );
    expect(
      screen.queryByText(zhCN.voiceCompanion.serviceUnavailableBadge),
    ).toBeNull();
    expect(screen.getByTestId("local-only-privacy-badge")).toBeVisible();
  });
});
