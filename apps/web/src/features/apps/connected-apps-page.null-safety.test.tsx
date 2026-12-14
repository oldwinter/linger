import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ConnectedAppsPage } from "./connected-apps-page";

describe("ConnectedAppsPage Go null-field safety (#1192)", () => {
  afterEach(() => {
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("searches safely when app or web search descriptions and tenant items are null from Go", async () => {
    const runtime = createTestTeamHubRuntime();
    const baseCatalog = await runtime.client.listExternalApps();
    vi.spyOn(runtime.client, "listExternalApps").mockResolvedValue({
      ...baseCatalog,
      apps: baseCatalog.apps.map((app) =>
        app.key === "gmail"
          ? {
              ...app,
              description: null as unknown as string,
            }
          : app,
      ),
    });
    runtime.seed.webSearch = {
      ...runtime.seed.webSearch,
      backends: runtime.seed.webSearch.backends.map((entry) =>
        entry.id === "tavily"
          ? {
              ...entry,
              description: null as unknown as string,
            }
          : entry,
      ),
    };
    runtime.server.on("GET", "/v0/tenants", () => ({ items: null }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <MemoryRouter initialEntries={["/apps"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ConnectedAppsPage />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const searchInput = await screen.findByRole("searchbox", {
      name: "Search connectors",
    });
    fireEvent.change(searchInput, { target: { value: "gmail" } });
    expect(
      within(
        screen.getByRole("region", { name: "Application connections" }),
      ).getByRole("button", { name: "Gmail" }),
    ).toBeVisible();

    // Also verify zh-CN path where appDescription returns localized copy before checking raw app.description.
    await setLanguage("zh-CN");
    fireEvent.change(searchInput, { target: { value: "gmail" } });
    expect(screen.getByRole("button", { name: "Gmail" })).toBeVisible();
  });
});
