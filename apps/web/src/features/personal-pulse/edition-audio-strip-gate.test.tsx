// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";

import { EditionAudioStrip } from "./edition-audio-strip";

afterEach(() => {
  cleanup();
  setExperimentalFeatureEnabled(
    "acc-pulse-gate",
    "voice-companion-bot-fm",
    false,
  );
});

describe("EditionAudioStrip Bot FM Labs gating (#1282)", () => {
  it("hides Open Bot FM when voice-companion-bot-fm is disabled and shows it when enabled", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const disabledView = render(
      <QueryClientProvider client={queryClient}>
        <ExperimentalFeaturesProvider accountId="acc-pulse-gate">
          <MemoryRouter>
            <EditionAudioStrip
              narration="Morning briefing summary."
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </ExperimentalFeaturesProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Listen to edition" }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: "Open Bot FM" })).toBeNull();
    disabledView.unmount();

    setExperimentalFeatureEnabled(
      "acc-pulse-gate",
      "voice-companion-bot-fm",
      true,
    );

    render(
      <QueryClientProvider client={queryClient}>
        <ExperimentalFeaturesProvider accountId="acc-pulse-gate">
          <MemoryRouter>
            <EditionAudioStrip
              narration="Morning briefing summary."
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </ExperimentalFeaturesProvider>
      </QueryClientProvider>,
    );

    const link = screen.getByRole("link", { name: "Open Bot FM" });
    expect(link).toBeVisible();
    expect(link).toHaveClass("rounded-lg");
    expect(link).toHaveAttribute(
      "href",
      "/t/tenant-northstar/briefing?tab=bot-fm",
    );
  });
});
