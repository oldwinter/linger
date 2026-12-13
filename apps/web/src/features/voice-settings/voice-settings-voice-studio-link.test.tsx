import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { VoiceSettingsPage } from "./voice-settings-page";

afterEach(() => {
  cleanup();
});

describe("VoiceSettingsPage local voice cloning entry", () => {
  it("mounts a direct Voice Studio link inside Local voice settings pointing to /briefing?tab=studio", async () => {
    const tenantId = "tenant-voice-clone";
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        active_speech_provider: "local",
        live_supported: false,
        local_speech_available: true,
        local_speech_enabled: true,
        soniox_key: { configured: false, source: "none" },
        xai_key: { configured: false, source: "none" },
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
      language: "auto",
      local_computer_id: null,
      speech_provider: "local",
      tts_engine: "local",
      tts_model_id: "kokoro-v1.1-zh",
      tts_speed: 1,
      tts_voice: "zf_001",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/voice`]}>
            <Routes>
              <Route
                element={<VoiceSettingsPage />}
                path="/t/:tenantId/settings/voice"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const studioLink = await screen.findByTestId(
      "voice-settings-open-voice-studio",
    );
    expect(studioLink).toBeVisible();
    expect(studioLink).toHaveAttribute(
      "href",
      `/t/${tenantId}/briefing?tab=studio`,
    );
  });
});
