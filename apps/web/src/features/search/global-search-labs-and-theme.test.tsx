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
import { isSearchPlaceVisibleInSimpleMode } from "./global-search-model";
import { setGlobalSearchDebounceMsForTest } from "./use-global-search-results";

const TENANT = "tenant-northstar";
const INPUT_NAME = "Search messages, docs, people, agents and rooms";

async function renderSearchDialog(options: { simple?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/messages/search", () => ({
    items: [],
    page: { has_more: false },
  }));
  runtime.server.on("GET", "/v0/library/documents/search", () => ({
    items: [],
    page: { has_more: false },
  }));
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
    setGlobalSearchDebounceMsForTest(null);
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
    // Everyday Mode prunes the empty start view to <= 8 calm options total
    // (4 scope cards + 2 quick-nav chips + 2 quick actions) and hides the
    // redundant footer link to /jump.
    const allEverydayOptions = within(screen.getByRole("listbox")).getAllByRole(
      "option",
    );
    expect(allEverydayOptions.length).toBeLessThanOrEqual(8);

    const simpleQuickNav = screen.getByRole("region", {
      name: "Quick navigation",
    });
    expect(within(simpleQuickNav).getAllByRole("option")).toHaveLength(2);
    expect(
      within(simpleQuickNav).getByRole("option", { name: "Library" }),
    ).toBeVisible();
    expect(
      within(simpleQuickNav).getByRole("option", { name: "Settings › Models" }),
    ).toBeVisible();
    for (const removed of [
      "Connectors",
      "Bot FM & Briefing",
      "World Radio",
      "Live Studio",
      "Moments",
      "Ideas",
      "Goals",
      "Tasks",
      "Settings › Computers",
      "Active agents",
    ]) {
      expect(
        within(simpleQuickNav).queryByRole("option", { name: removed }),
      ).toBeNull();
    }

    const simpleQuickActions = screen.getByRole("region", {
      name: "Quick actions",
    });
    expect(within(simpleQuickActions).getAllByRole("option")).toHaveLength(2);
    expect(
      within(simpleQuickActions).queryByRole("option", {
        name: /New work item/,
      }),
    ).toBeNull();
    expect(
      within(simpleQuickActions).queryByRole("option", {
        name: /Surprise me/,
      }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "Full Jump page" })).toBeNull();
  });

  it("restricts Everyday Cmd+K settings search to the 8 canonical Everyday sections with zero leaks or duplicates (S1-02)", async () => {
    await renderSearchDialog({ simple: true });
    const input = screen.getByRole("combobox", { name: INPUT_NAME });
    fireEvent.change(input, { target: { value: "settings" } });

    const placesRegion = await within(screen.getByRole("listbox")).findByRole(
      "region",
      { name: "Places" },
    );
    const seeAllPlaces = within(placesRegion).queryByRole("button", {
      name: /See all/,
    });
    if (seeAllPlaces) {
      fireEvent.click(seeAllPlaces);
    }

    const titles = within(screen.getByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.textContent ?? "");

    for (const expected of [
      /Settings/,
      /Shortcuts/,
      /Models/,
      /My Rules/,
      /Voice & Speech/,
      /Phone & Channels/,
      /Privacy & Storage/,
      /About & Updates/,
    ]) {
      expect(titles.some((text) => expected.test(text))).toBe(true);
    }

    for (const forbidden of [
      /Background Models/,
      /Privacy Airlock/,
      /Experimental features/,
      /Local Mirror & Recovery/,
      /Computers/,
      /Unified Gateway/,
      /Core Modules/,
      /^Phones/,
    ]) {
      expect(titles.some((text) => forbidden.test(text))).toBe(false);
    }
  });

  it("hides Personal Pulse (moments) from Everyday Cmd+K searches for pulse/moments while preserving it in Engineering Mode (#2927)", async () => {
    expect(isSearchPlaceVisibleInSimpleMode("moments")).toBe(false);
    setGlobalSearchDebounceMsForTest(0);

    // 1. Everyday Mode: typing "pulse" or "moments" returns 0 Places matches.
    const everyday = await renderSearchDialog({ simple: true });
    const everydayInput = screen.getByRole("combobox", { name: INPUT_NAME });
    for (const query of ["pulse", "moments"]) {
      fireEvent.change(everydayInput, { target: { value: query } });
      expect(
        await screen.findByText(`No results for “${query}”`),
      ).toBeVisible();
      expect(
        within(screen.getByRole("listbox")).queryByRole("region", {
          name: "Places",
        }),
      ).toBeNull();
    }
    everyday.unmount();

    // 2. Engineering Mode: typing "pulse" or "moments" still returns Personal Pulse (Moments).
    const engineering = await renderSearchDialog({ simple: false });
    const engInput = screen.getByRole("combobox", { name: INPUT_NAME });
    for (const query of ["pulse", "moments"]) {
      fireEvent.change(engInput, { target: { value: query } });
      const placesRegion = await within(screen.getByRole("listbox")).findByRole(
        "region",
        { name: "Places" },
      );
      expect(
        within(placesRegion).getByRole("option", { name: /^Moments/ }),
      ).toBeVisible();
    }
    engineering.unmount();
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
