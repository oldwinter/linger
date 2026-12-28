import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import {
  TeamHubRuntimeProvider,
  useTeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { webSearchBackendsQueryOptions } from "./web-search-backends";
import { WebSearchPreferencesSections } from "./web-search-preferences-sections";

function WebSearchPreferencesHarness({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const webSearch = useQuery(webSearchBackendsQueryOptions(client, tenantId));
  return (
    <WebSearchPreferencesSections tenantId={tenantId} webSearch={webSearch} />
  );
}

function renderWebSearchPreferences(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  return render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WebSearchPreferencesHarness tenantId={runtime.seed.tenant.id} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  window.localStorage.clear();
});

describe("WebSearchPreferencesSections chaos resilience", () => {
  it("renders cleanly under StrictMode when Go serializes available_engines and available_free_sources as null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/web-search/backends", () => ({
      allow_provider_open: false,
      backends: [],
      default_backend: "direct",
      key_storage_available: true,
      local_search: {
        available_engines: null,
        available_free_sources: null,
        enabled: true,
        free_sources: null,
        limit: 10,
        max_engines: 3,
        sources: null,
      },
    }));

    renderWebSearchPreferences(runtime);

    expect(
      await screen.findByTestId("web-search-preferences-sections"),
    ).toBeVisible();
    expect(screen.getByTestId("web-search-local-enabled-toggle")).toBeChecked();
    expect(
      screen.getByTestId("web-search-allow-provider-open-toggle"),
    ).not.toBeChecked();
    expect(screen.queryByTestId(/^web-search-engine-/)).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^web-search-free-/)).not.toBeInTheDocument();
  });

  it("renders unknown forward-compatible engine and free-source keys with safe fallback labels while dropping null and empty items", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/web-search/backends", () => ({
      allow_provider_open: true,
      backends: [],
      default_backend: "direct",
      key_storage_available: true,
      local_search: {
        available_engines: [
          "google",
          "kagi_future_engine",
          null,
          "   ",
          "google",
          42,
        ],
        available_free_sources: ["duckduckgo", "searx_future_source", null, ""],
        enabled: true,
        free_sources: ["duckduckgo", null],
        limit: 8,
        max_engines: 3,
        sources: ["google", "kagi_future_engine", null],
      },
    }));

    renderWebSearchPreferences(runtime);

    const googleButton = await screen.findByTestId("web-search-engine-google");
    expect(googleButton).toHaveTextContent("Google");
    expect(googleButton).toHaveAttribute("aria-pressed", "true");

    const futureEngineButton = screen.getByTestId(
      "web-search-engine-kagi_future_engine",
    );
    expect(futureEngineButton).toHaveTextContent("kagi_future_engine");
    expect(futureEngineButton).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByTestId(/^web-search-engine-/)).toHaveLength(2);

    const duckDuckGoButton = screen.getByTestId("web-search-free-duckduckgo");
    expect(duckDuckGoButton).toHaveTextContent("DuckDuckGo");
    expect(duckDuckGoButton).toHaveAttribute("aria-pressed", "true");

    const futureFreeButton = screen.getByTestId(
      "web-search-free-searx_future_source",
    );
    expect(futureFreeButton).toHaveTextContent("searx_future_source");
    expect(futureFreeButton).toHaveAttribute("aria-pressed", "false");
    expect(screen.getAllByTestId(/^web-search-free-/)).toHaveLength(2);
  });
});
