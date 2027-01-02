import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import {
  ATMOSPHERE_STORAGE_KEY,
  getLiveAtmosphereSnapshot,
  initLiveAtmosphere,
  resetLiveAtmosphereForTest,
  setLiveAtmosphereCity,
} from "@/app/live-atmosphere";
import { resetThemeForTest, THEME_STORAGE_KEY } from "@/app/theme";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountSettingsPage } from "./account-settings-page";
import {
  isDefaultDisplayName,
  isDefaultLoginEmail,
} from "./account-profile-hero";

function renderAccountSettings() {
  const runtime = createTestTeamHubRuntime();
  const router = createMemoryRouter(
    [
      {
        element: <AccountSettingsPage />,
        path: "/t/:tenantId/settings/account",
      },
    ],
    { initialEntries: ["/t/tenant-northstar/settings/account"] },
  );
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  localStorage.removeItem(THEME_STORAGE_KEY);
  localStorage.removeItem(ATMOSPHERE_STORAGE_KEY);
  resetThemeForTest();
  resetLiveAtmosphereForTest();
  resetLanguageForTest();
});

describe("AccountSettingsPage appearance", () => {
  it("does not paint a pill combobox with its adjacent switch's checked or focus state", async () => {
    renderAccountSettings();
    const toggle = await screen.findByTestId("live-atmosphere-toggle");
    expect(toggle).toBeChecked();
    const phase = screen.getByRole("combobox", { name: "Sky phase" });
    const location = screen.getByRole("combobox", { name: "Solar reference" });
    expect(phase).toHaveClass("select-pill");
    expect(location).toHaveClass("select-pill");
    const globals = readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../app/globals.css",
      ),
      "utf8",
    );
    const selectors =
      globals.match(/^input[^\n]+\+ \.select-pill[^,{\n]*/gmu) ?? [];
    expect(selectors.some((selector) => selector.includes(":checked"))).toBe(
      true,
    );
    expect(
      selectors.some((selector) => selector.includes(":focus-visible")),
    ).toBe(true);
    toggle.focus();
    for (const selector of selectors) {
      expect(phase.matches(selector)).toBe(false);
      expect(location.matches(selector)).toBe(false);
    }
  });

  it("switches between System, Light, Dark, and Black and persists to localStorage", async () => {
    renderAccountSettings();

    const group = await screen.findByRole("radiogroup", { name: "Appearance" });
    const systemRadio = within(group).getByRole("radio", { name: "System" });
    const lightRadio = within(group).getByRole("radio", { name: "Light" });
    const darkRadio = within(group).getByRole("radio", { name: "Dark" });
    const blackRadio = within(group).getByRole("radio", { name: "Black" });

    expect(systemRadio).toHaveAttribute("aria-checked", "true");

    fireEvent.click(darkRadio);
    expect(darkRadio).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themeVariant).toBeUndefined();
    expect(document.documentElement.style.colorScheme).toBe("dark");

    fireEvent.click(blackRadio);
    expect(blackRadio).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("black");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themeVariant).toBe("black");
    expect(document.documentElement.style.colorScheme).toBe("dark");

    fireEvent.click(lightRadio);
    expect(lightRadio).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.themeVariant).toBeUndefined();

    fireEvent.click(systemRadio);
    expect(systemRadio).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
  });

  it("localizes all four Appearance options including Black in zh-CN", async () => {
    await setLanguage("zh-CN");
    renderAccountSettings();

    const group = await screen.findByRole("radiogroup", {
      name: zhCN.theme.appearance,
    });
    const blackRadio = within(group).getByRole("radio", {
      name: zhCN.theme.black,
    });
    expect(blackRadio).toBeVisible();
    fireEvent.click(blackRadio);
    expect(blackRadio).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("black");
    expect(document.documentElement.dataset.themeVariant).toBe("black");
  });

  it("handles missing account name/email and missing identity actors without crashing", async () => {
    expect(isDefaultDisplayName(undefined)).toBe(false);
    expect(isDefaultDisplayName(null)).toBe(false);
    expect(isDefaultLoginEmail(undefined)).toBe(false);
    expect(isDefaultLoginEmail(null)).toBe(false);

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/account-profile", () => ({
        avatar_image: null,
        background_image: null,
        email: null,
        id: "acc_partial",
        name: undefined,
      }))
      .on("GET", "/v0/me", () => ({
        account: { id: "acc_partial" },
        actors: null,
      }));
    const router = createMemoryRouter(
      [
        {
          element: <AccountSettingsPage />,
          path: "/t/:tenantId/settings/account",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/settings/account"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("region", { name: "Profile appearance" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Copy sign-in account" }),
    ).toBeNull();
  });

  it("consolidates language, appearance, left navigation, and desktop notifications into one Preferences card", async () => {
    renderAccountSettings();

    const preferences = await screen.findByRole("region", {
      name: "Preferences",
    });
    const cards = preferences.querySelectorAll(".divide-inset.rounded-2xl");
    expect(cards).toHaveLength(1);
    const card = cards[0] as HTMLElement;

    expect(
      within(card).getByRole("combobox", { name: "Interface language" }),
    ).toBeVisible();
    const appearanceGroup = within(card).getByRole("radiogroup", {
      name: "Appearance",
    });
    expect(appearanceGroup).toHaveClass("settings-appearance-grid");
    expect(within(appearanceGroup).getAllByRole("radio")).toHaveLength(4);
    expect(appearanceGroup.querySelectorAll("img")).toHaveLength(0);
    expect(
      within(appearanceGroup).getByRole("radio", { name: "System" }),
    ).toHaveClass("settings-appearance-card");
    expect(within(card).queryByTestId("botanical-palette-swatches")).toBeNull();
    expect(within(card).getByText("Left navigation")).toBeVisible();
    expect(
      within(card).getByRole("button", { name: "Customize" }),
    ).toBeVisible();
    expect(within(card).getByText("Desktop notifications")).toBeVisible();

    // Browser preferences remains a separate section below Preferences.
    expect(screen.getByRole("region", { name: "This browser" })).toBeVisible();
  });

  it("localizes LiveAtmosphereSettingRow city caption in zh-CN (#1757)", async () => {
    await setLanguage("zh-CN");
    setLiveAtmosphereCity("shanghai");
    renderAccountSettings();

    const row = await screen.findByTestId("live-atmosphere-setting-row");
    expect(row).toHaveTextContent(
      `${zhCN.liveAtmosphere.cityShanghai} (UTC+8)`,
    );
    expect(row.textContent).not.toContain("Shanghai (UTC+8)");

    const location = within(row).getByRole("combobox", {
      name: zhCN.liveAtmosphere.locationLabel,
    });
    fireEvent.click(location);
    fireEvent.click(
      await screen.findByRole("option", {
        name: `${zhCN.liveAtmosphere.cityTokyo} · UTC+9`,
      }),
    );
    expect(row).toHaveTextContent(`${zhCN.liveAtmosphere.cityTokyo} (UTC+9)`);
    expect(row.textContent).not.toContain("Tokyo (UTC+9)");
  });

  it("renders the live sky preview bar across active, off, and Pure Black paused states", async () => {
    initLiveAtmosphere();
    renderAccountSettings();

    const row = await screen.findByTestId("live-atmosphere-setting-row");
    const preview = within(row).getByTestId("live-atmosphere-preview-bar");
    expect(preview).toHaveAttribute("data-atmosphere-state", "active");
    expect(preview).toHaveTextContent("Live");

    // Switching phase updates the preview immediately.
    const phaseSelect = within(row).getByRole("combobox", {
      name: "Sky phase",
    });
    fireEvent.click(phaseSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Dusk" }));
    expect(preview).toHaveAttribute("data-atmosphere-phase", "dusk");
    expect(preview).toHaveTextContent("Dusk · Pinned");

    // Switching to Pure Black pauses atmosphere and shows the neutral paused state.
    const appearanceGroup = screen.getByRole("radiogroup", {
      name: "Appearance",
    });
    fireEvent.click(
      within(appearanceGroup).getByRole("radio", { name: "Black" }),
    );
    expect(preview).toHaveAttribute("data-atmosphere-state", "paused-black");
    expect(preview).toHaveTextContent("Paused on Pure Black theme");
    expect(preview).toHaveTextContent("Paused");
    const blackToggle = within(row).getByTestId("live-atmosphere-toggle");
    expect(blackToggle).toBeDisabled();
    expect(blackToggle).not.toBeChecked();
    const blackSyncBtn = within(row).getByTestId(
      "live-atmosphere-world-radio-sync",
    );
    expect(blackSyncBtn).toBeDisabled();
    expect(blackSyncBtn).toHaveAttribute("aria-pressed", "false");
    expect(blackSyncBtn).toHaveAttribute("data-sync-state", "paused-black");

    // Returning to Light restores active state; turning the switch off renders off state.
    fireEvent.click(
      within(appearanceGroup).getByRole("radio", { name: "Light" }),
    );
    expect(preview).toHaveAttribute("data-atmosphere-state", "active");

    const toggle = within(row).getByTestId("live-atmosphere-toggle");
    fireEvent.click(toggle);
    expect(preview).toHaveAttribute("data-atmosphere-state", "off");
    expect(preview).toHaveTextContent("Ambient sky glow is turned off");
    expect(preview).toHaveTextContent("Off");
  });

  it("disables Sync with World Radio when a manual phase is pinned and toggles cleanly in Auto mode", async () => {
    initLiveAtmosphere();
    renderAccountSettings();

    const row = await screen.findByTestId("live-atmosphere-setting-row");
    const syncBtn = within(row).getByTestId("live-atmosphere-world-radio-sync");
    expect(syncBtn).toBeEnabled();
    expect(syncBtn).toHaveAttribute("aria-pressed", "true");
    expect(syncBtn).toHaveAttribute("data-sync-state", "on");
    expect(
      within(row).getByTestId("live-atmosphere-world-radio-note"),
    ).toHaveTextContent(
      "Automatically follows the tuned World Radio station's city sky while playing.",
    );

    // Toggling off in Auto mode updates aria-pressed, data-sync-state, and persisted preference.
    fireEvent.click(syncBtn);
    expect(syncBtn).toHaveAttribute("aria-pressed", "false");
    expect(syncBtn).toHaveAttribute("data-sync-state", "off");
    expect(getLiveAtmosphereSnapshot().preferences.syncWorldRadio).toBe(false);
    expect(
      within(row).queryByTestId("live-atmosphere-world-radio-note"),
    ).toBeNull();

    // Re-enabling sync in Auto mode restores active state.
    fireEvent.click(syncBtn);
    expect(syncBtn).toHaveAttribute("aria-pressed", "true");
    expect(syncBtn).toHaveAttribute("data-sync-state", "on");
    expect(getLiveAtmosphereSnapshot().preferences.syncWorldRadio).toBe(true);

    // Selecting a manual phase disables the button and explains Auto-only precedence.
    const phaseSelect = within(row).getByRole("combobox", {
      name: "Sky phase",
    });
    fireEvent.click(phaseSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Dawn" }));

    expect(syncBtn).toBeDisabled();
    expect(syncBtn).toHaveAttribute("aria-pressed", "false");
    expect(syncBtn).toHaveAttribute("data-sync-state", "disabled-manual");
    expect(
      within(row).getByTestId("live-atmosphere-world-radio-note"),
    ).toHaveTextContent(
      "Only available when Sky phase is set to Auto; a pinned phase overrides World Radio sync.",
    );

    // Clicking while disabled must not mutate syncWorldRadio.
    fireEvent.click(syncBtn);
    expect(getLiveAtmosphereSnapshot().preferences.syncWorldRadio).toBe(true);

    // Returning to Auto re-enables the button with the saved sync preference intact.
    fireEvent.click(phaseSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Auto" }));
    expect(syncBtn).toBeEnabled();
    expect(syncBtn).toHaveAttribute("aria-pressed", "true");
    expect(syncBtn).toHaveAttribute("data-sync-state", "on");
  });

  it("localizes the preview bar and World Radio sync hints in zh-CN", async () => {
    await setLanguage("zh-CN");
    initLiveAtmosphere();
    renderAccountSettings();

    const row = await screen.findByTestId("live-atmosphere-setting-row");
    const preview = within(row).getByTestId("live-atmosphere-preview-bar");
    expect(preview).toHaveAttribute(
      "aria-label",
      zhCN.liveAtmosphere.previewLabel,
    );
    expect(preview).toHaveTextContent(zhCN.liveAtmosphere.previewLiveBadge);
    expect(
      within(row).getByTestId("live-atmosphere-world-radio-note"),
    ).toHaveTextContent(zhCN.liveAtmosphere.syncWorldRadioActiveHint);

    const phaseSelect = within(row).getByRole("combobox", {
      name: zhCN.liveAtmosphere.phaseLabel,
    });
    fireEvent.click(phaseSelect);
    fireEvent.click(
      await screen.findByRole("option", {
        name: zhCN.liveAtmosphere.phaseNight,
      }),
    );
    const syncBtn = within(row).getByTestId("live-atmosphere-world-radio-sync");
    expect(syncBtn).toBeDisabled();
    expect(syncBtn).toHaveAttribute(
      "title",
      zhCN.liveAtmosphere.syncWorldRadioAutoOnlyHint,
    );
    expect(
      within(row).getByTestId("live-atmosphere-world-radio-note"),
    ).toHaveTextContent(zhCN.liveAtmosphere.syncWorldRadioAutoOnlyHint);
  });
});
