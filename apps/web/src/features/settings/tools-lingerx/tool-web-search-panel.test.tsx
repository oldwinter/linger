// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ToolWebSearchPanel } from "./panels/tool-web-search-panel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderWebSearchTool(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/settings/tools/web-search",
        element: <ToolWebSearchPanel />,
      },
    ],
    { initialEntries: ["/t/tenant-northstar/settings/tools/web-search"] },
  );

  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("ToolWebSearchPanel", () => {
  it("saves local fallback search preferences and toggles allow_provider_open via TeamHub APIs", async () => {
    const runtime = createTestTeamHubRuntime();
    let allowProviderOpen = false;
    let localSearch = {
      enabled: true,
      sources: ["google", "bing"] as const,
      free_sources: ["duckduckgo"] as const,
      limit: 10,
      available_engines: [
        "google",
        "bing",
        "baidu",
        "brave_web",
        "sogou",
        "yahoo",
        "yandex",
      ] as const,
      available_free_sources: ["duckduckgo", "you"] as const,
      max_engines: 7,
    };

    runtime.server.on("GET", "/v0/web-search/backends", () => ({
      default_open: "direct",
      default_search: "tavily",
      chosen_default_search: "tavily",
      can_save_keys: true,
      allow_provider_open: allowProviderOpen,
      local_search: localSearch,
      backends: [
        {
          id: "tavily",
          name: "Tavily",
          description: "AI search API.",
          tier: "key",
          commands: ["search", "open"],
          filters: ["recency", "site"],
          max_limit: 20,
          max_sites: 10,
          keyless: false,
          official_key_check: true,
          status: "ready",
          key_state: "verified",
        },
      ],
    }));

    const localPutSpy = vi.fn(({ body }: { body: Record<string, unknown> }) => {
      localSearch = {
        ...localSearch,
        enabled: Boolean(body.enabled),
        sources:
          (body.sources as typeof localSearch.sources) ?? localSearch.sources,
        free_sources:
          (body.free_sources as typeof localSearch.free_sources) ??
          localSearch.free_sources,
        limit: Number(body.limit ?? localSearch.limit),
      };
      return localSearch;
    });
    const settingsPutSpy = vi.fn(
      ({ body }: { body: { allow_provider_open: boolean } }) => {
        allowProviderOpen = Boolean(body.allow_provider_open);
        return { allow_provider_open: allowProviderOpen };
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/web-search/local-search",
      localPutSpy as never,
    );
    runtime.server.on(
      "PUT",
      "/v0/web-search/settings",
      settingsPutSpy as never,
    );

    renderWebSearchTool(runtime);

    expect(await screen.findByText("Tavily")).toBeVisible();
    const saveBtn = await screen.findByTestId("web-search-local-save-btn");
    expect(saveBtn).toBeDisabled();

    // Add Baidu engine and You.com free source, then save.
    fireEvent.click(screen.getByTestId("web-search-engine-baidu"));
    fireEvent.click(screen.getByTestId("web-search-free-you"));
    expect(saveBtn).toBeEnabled();
    fireEvent.click(saveBtn);

    await waitFor(() => expect(localPutSpy).toHaveBeenCalledTimes(1));
    expect(localPutSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          enabled: true,
          sources: ["google", "bing", "baidu"],
          free_sources: ["duckduckgo", "you"],
          limit: 10,
        },
      }),
    );
    expect(
      await screen.findByText("Local search preferences saved."),
    ).toBeVisible();

    // Toggle public webpage reading provider fallback.
    const readingToggle = screen.getByTestId(
      "web-search-allow-provider-open-toggle",
    );
    fireEvent.click(readingToggle);
    await waitFor(() => expect(settingsPutSpy).toHaveBeenCalledTimes(1));
    expect(settingsPutSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { allow_provider_open: true },
      }),
    );
  });
});
