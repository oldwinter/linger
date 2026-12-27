import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetExperimentalFeaturesSessionFallback,
  setExperimentalFeatureEnabled,
} from "@/features/labs/experimental-features-store";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { GlobalSearchDialog } from "./global-search-dialog";

const TENANT = "tenant-northstar";
const INPUT_NAME = "Search messages, docs, people, agents and rooms";

async function renderSearchDialog(options: { simple?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = createTestTeamHubRuntime();
  const onClose = vi.fn();
  const router = createMemoryRouter(
    [
      {
        element: <GlobalSearchDialog onClose={onClose} tenantId={TENANT} />,
        path: "/t/:tenantId/library",
      },
      { element: <div />, path: "*" },
    ],
    { initialEntries: [`/t/${TENANT}/library`] },
  );
  const interfaceValue =
    options.simple !== undefined
      ? ({ simple: options.simple } as Parameters<
          typeof InterfaceContext.Provider
        >[0]["value"])
      : null;

  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <InterfaceContext value={interfaceValue}>
          <RouterProvider router={router} />
        </InterfaceContext>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole("combobox", { name: INPUT_NAME });
  return { onClose, unmount: view.unmount };
}

describe("Global search Labs gating and Black theme copy", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetExperimentalFeaturesSessionFallback();
  });

  afterEach(() => {
    window.localStorage.clear();
    resetExperimentalFeaturesSessionFallback();
    vi.restoreAllMocks();
  });

  it("hides disabled Labs entries from start-view Quick navigation and reveals allowed entries on opt-in in either mode (#1001)", async () => {
    const defaultRender = await renderSearchDialog({ simple: false });
    const defaultQuickNav = screen.getByRole("region", {
      name: "Quick navigation",
    });
    expect(within(defaultQuickNav).getAllByRole("option")).toHaveLength(10);
    expect(
      within(defaultQuickNav).queryByRole("option", {
        name: "Bot FM & Briefing",
      }),
    ).toBeNull();
    expect(
      within(defaultQuickNav).queryByRole("option", { name: "World Radio" }),
    ).toBeNull();
    expect(
      within(defaultQuickNav).queryByRole("option", { name: "Live Studio" }),
    ).toBeNull();
    defaultRender.unmount();

    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    setExperimentalFeatureEnabled(undefined, "live-studio", true);

    const expertRender = await renderSearchDialog({ simple: false });
    const expertQuickNav = screen.getByRole("region", {
      name: "Quick navigation",
    });
    expect(within(expertQuickNav).getAllByRole("option")).toHaveLength(13);
    expect(
      within(expertQuickNav).getByRole("option", { name: "Bot FM & Briefing" }),
    ).toBeVisible();
    expect(
      within(expertQuickNav).getByRole("option", { name: "World Radio" }),
    ).toBeVisible();
    expect(
      within(expertQuickNav).getByRole("option", { name: "Live Studio" }),
    ).toBeVisible();
    expertRender.unmount();

    await renderSearchDialog({ simple: true });
    const simpleQuickNav = screen.getByRole("region", {
      name: "Quick navigation",
    });
    expect(within(simpleQuickNav).getAllByRole("option")).toHaveLength(12);
    expect(
      within(simpleQuickNav).queryByRole("option", { name: "Connectors" }),
    ).toBeNull();
    expect(
      within(simpleQuickNav).getByRole("option", {
        name: "Bot FM & Briefing",
      }),
    ).toBeVisible();
    expect(
      within(simpleQuickNav).getByRole("option", { name: "World Radio" }),
    ).toBeVisible();
    expect(
      within(simpleQuickNav).getByRole("option", { name: "Live Studio" }),
    ).toBeVisible();
  });

  it.each(["black", "\u7eaf\u9ed1"])(
    "matches %s appearance keyword to Toggle appearance (Dark / Light / Black) (#1055)",
    async (query) => {
      const themeListener = vi.fn();
      window.addEventListener("linger:cycle-theme", themeListener);
      try {
        const harness = await renderSearchDialog();
        const input = screen.getByRole("combobox", { name: INPUT_NAME });
        fireEvent.change(input, { target: { value: query } });

        const themeOption = await within(
          screen.getByRole("listbox"),
        ).findByRole("option", {
          name: /Toggle appearance \(Dark \/ Light \/ Black\)/,
        });
        expect(themeOption).toHaveTextContent(
          "Switch between Dark, Light, and Black mode",
        );
        fireEvent.click(themeOption);
        expect(themeListener).toHaveBeenCalledTimes(1);
        expect(harness.onClose).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener("linger:cycle-theme", themeListener);
      }
    },
  );
});
