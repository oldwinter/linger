import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { GlobalSearchDialog } from "./global-search-dialog";

const TENANT = "tenant-northstar";
const ACCOUNT_ID = "acct-world-radio-cmdk";

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {`${location.pathname}${location.search}`}
    </output>
  );
}

async function renderGlobalSearch(accountId = ACCOUNT_ID) {
  const onClose = vi.fn();
  const runtime = createTestTeamHubRuntime();
  const queryClient = createAppQueryClient();
  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <LocationProbe />
            <GlobalSearchDialog onClose={onClose} tenantId={TENANT} />
          </>
        ),
        path: "/t/:tenantId/library",
      },
      { element: <LocationProbe />, path: "*" },
    ],
    { initialEntries: [`/t/${TENANT}/library`] },
  );
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ExperimentalFeaturesProvider accountId={accountId}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </ExperimentalFeaturesProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole("combobox");
  return { onClose, view };
}

afterEach(() => {
  cleanup();
  setExperimentalFeatureEnabled(ACCOUNT_ID, "voice-companion-bot-fm", false);
  resetLanguageForTest();
});

describe("GlobalSearchDialog World Radio quick navigation gating", () => {
  it("hides World Radio from Cmd+K quick navigation and search when Labs is OFF", async () => {
    await renderGlobalSearch();

    const quickNav = screen.getByRole("region", { name: "Quick navigation" });
    expect(
      within(quickNav).queryByRole("option", { name: "World Radio" }),
    ).toBeNull();

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "World Radio" } });
    await waitFor(() => {
      expect(screen.queryByRole("option", { name: /World Radio/i })).toBeNull();
    });
  });

  it("surfaces World Radio in Cmd+K quick navigation when Labs is ON and opens /radio on click", async () => {
    setExperimentalFeatureEnabled(ACCOUNT_ID, "voice-companion-bot-fm", true);
    await setLanguage("zh-CN");
    const { onClose } = await renderGlobalSearch();

    const quickNav = screen.getByRole("region", {
      name: zhCN.search.quickNavigation,
    });
    const radioOption = within(quickNav).getByRole("option", {
      name: zhCN.jump.placeWorldRadioTitle,
    });
    expect(radioOption).toBeVisible();

    fireEvent.click(radioOption);
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/radio`,
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
