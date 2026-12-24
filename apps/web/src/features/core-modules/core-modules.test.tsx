import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadSecondaryRoute } from "@/app/routes/secondary-route-loaders";
import { EXPERIMENTAL_FEATURE_IDS } from "@/features/labs/experimental-features";
import { airgapCapsuleMessages } from "@/features/airgap/airgap-capsule.messages";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { buildSearchCommands } from "@/features/search/global-search-model";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  CORE_MODULE_IDS,
  isJumpPlaceDisabledByCoreModules,
  isSearchCommandDisabledByCoreModules,
} from "./core-modules";
import { CORE_MODULES } from "./core-modules-catalog";
import { CoreModuleRouteGate } from "./core-module-route-gate";
import { CoreModulesProvider } from "./core-modules-context";
import { CoreModulesSettingsPage } from "./core-modules-settings-page";
import { coreModulesStorageKey } from "./core-modules-store";

function renderSettingsPage() {
  return render(
    <MemoryRouter initialEntries={["/t/tenant_1/settings/modules"]}>
      <AirgapProvider initialState={{ available: true, enabled: true }}>
        <CoreModulesProvider accountId="acc_1">
          <Routes>
            <Route
              element={<CoreModulesSettingsPage />}
              path="/t/:tenantId/settings/modules"
            />
          </Routes>
        </CoreModulesProvider>
      </AirgapProvider>
    </MemoryRouter>,
  );
}

describe("Core Modules Web feature", () => {
  afterEach(() => {
    window.localStorage.removeItem(coreModulesStorageKey("acc_1"));
  });

  it("maintains strict disjointness from #975 Labs experimental features", () => {
    const labsSet = new Set<string>(EXPERIMENTAL_FEATURE_IDS);
    for (const id of CORE_MODULE_IDS) {
      expect(labsSet.has(id)).toBe(false);
    }
    expect(CORE_MODULE_IDS).toHaveLength(12);
  });

  it("filters modules, toggles state without deleting data, shows Airgap pause, resets defaults, and cross-links Labs", () => {
    renderSettingsPage();

    expect(
      screen.getByTestId("core-modules-settings-page"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("core-modules-summary").textContent).toContain(
      "12 active · 0 off",
    );
    expect(
      screen.getByTestId("core-modules-labs-crosslink"),
    ).toBeInTheDocument();

    // Companion & Mesh shows Paused by Air-Gapped while Airgap is ON.
    expect(
      screen.getByTestId("core-module-row-companion-mesh").textContent,
    ).toContain("Paused by Air-Gapped");

    // Toggle Dynamic Island HUD off.
    const hudToggle = screen.getByTestId("core-module-toggle-hud-island");
    fireEvent.click(hudToggle);
    expect(screen.getByTestId("core-modules-summary").textContent).toContain(
      "11 active · 1 off",
    );

    // Search filter narrows down cleanly.
    fireEvent.change(screen.getByTestId("core-modules-search"), {
      target: { value: "terminal" },
    });
    expect(
      screen.getByTestId("core-module-row-terminal-workspace"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("core-module-row-hud-island"),
    ).not.toBeInTheDocument();

    // Clear search and reset to defaults.
    fireEvent.change(screen.getByTestId("core-modules-search"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByTestId("core-modules-reset"));
    expect(screen.getByTestId("core-modules-summary").textContent).toContain(
      "12 active · 0 off",
    );
  });

  it.each(["en", "zh-CN"] as const)(
    "identifies each compact link by its module and preserves its destination in %s",
    async (language) => {
      await setLanguage(language);
      const view = renderSettingsPage();
      try {
        const action = language === "en" ? "Open" : zhCN.coreModules.openModule;
        for (const { id, routeSuffix } of CORE_MODULES) {
          const row = within(screen.getByTestId(`core-module-row-${id}`));
          if (!routeSuffix) {
            expect(row.queryByRole("link")).toBeNull();
            continue;
          }
          const title = row.getByRole("switch").getAttribute("aria-label");
          const name =
            language === "en" ? `${action} ${title}` : `${action}${title}`;
          const link = screen.getByRole("link", { name });
          expect(link).toBe(row.getByRole("link"));
          expect(link.textContent).toBe(action);
          expect(link).toHaveAttribute("href", `/t/tenant_1${routeSuffix}`);
        }
        const dashboard = within(
          screen.getByTestId("core-module-row-work-dashboard"),
        );
        fireEvent.click(dashboard.getByRole("switch"));
        expect(dashboard.queryByRole("link")).toBeNull();
      } finally {
        view.unmount();
        resetLanguageForTest();
      }
    },
  );

  it("clears only the search inline and resets both filters from an empty result", () => {
    renderSettingsPage();
    const search = screen.getByRole("searchbox");
    const workspace = screen.getByRole("button", { name: "Workspace" });
    const all = screen.getByRole("button", { name: "All" });
    const clearSearch = { name: "Clear search" };

    expect(screen.queryByRole("button", clearSearch)).toBeNull();
    fireEvent.click(workspace);
    fireEvent.change(search, { target: { value: "terminal" } });
    fireEvent.click(screen.getByRole("button", clearSearch));
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
    expect(screen.queryByRole("button", clearSearch)).toBeNull();
    expect(workspace).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("core-module-row-room-deck")).toBeVisible();
    expect(screen.queryByTestId("core-module-row-hud-island")).toBeNull();

    fireEvent.change(search, { target: { value: "zzz-no-match" } });
    expect(screen.getByText("No modules match your search.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("core-module-row-hud-island")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("exposes separate localized search and filter controls in Chinese", async () => {
    await setLanguage("zh-CN");
    const view = renderSettingsPage();
    try {
      const search = screen.getByRole("searchbox");
      fireEvent.change(search, { target: { value: "zzz-no-match" } });
      const m = zhCN.coreModules;
      expect(screen.getByRole("button", { name: m.clearSearch })).toBeVisible();
      expect(
        screen.getByRole("button", { name: m.clearFilters }),
      ).toBeVisible();
    } finally {
      view.unmount();
      resetLanguageForTest();
    }
  });

  it("gates disabled Core Module routes with a clean 1-click re-enable prompt", () => {
    window.localStorage.setItem(
      coreModulesStorageKey("acc_1"),
      JSON.stringify({ version: 1, disabled: ["work-dashboard"] }),
    );

    render(
      <MemoryRouter initialEntries={["/t/tenant_1/dashboard"]}>
        <AirgapProvider initialState={{ available: true, enabled: false }}>
          <CoreModulesProvider accountId="acc_1">
            <Routes>
              <Route
                element={
                  <CoreModuleRouteGate moduleId="work-dashboard">
                    <div data-testid="dashboard-content">Live Board</div>
                  </CoreModuleRouteGate>
                }
                path="/t/:tenantId/dashboard"
              />
            </Routes>
          </CoreModulesProvider>
        </AirgapProvider>
      </MemoryRouter>,
    );

    expect(
      screen.getByTestId("core-module-gate-work-dashboard"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-content")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: /Enable Work Dashboard/i }),
    );
    expect(screen.getByTestId("dashboard-content")).toBeInTheDocument();
  });

  it("maps valid non-404 routes and keeps jump places and search commands synchronized with disabled modules (P1-2, P1-4)", () => {
    const byId = new Map(CORE_MODULES.map((mod) => [mod.id, mod]));
    expect(byId.get("personal-knowledge")?.routeSuffix).toBe("/library/wiki");
    expect(byId.get("external-connectors")?.routeSuffix).toBe("/apps");
    expect(byId.get("terminal-workspace")?.routeSuffix).toBeUndefined();
    expect(byId.get("room-deck")?.routeSuffix).toBe("/rooms/catch-up");

    for (const mod of CORE_MODULES) {
      const disabled = new Set([mod.id]);
      for (const placeId of mod.jumpPlaceIds ?? []) {
        expect(isJumpPlaceDisabledByCoreModules(placeId, disabled)).toBe(true);
      }
    }

    expect(
      isJumpPlaceDisabledByCoreModules(
        "wiki-projects",
        new Set(["personal-knowledge"]),
      ),
    ).toBe(true);
    expect(
      isSearchCommandDisabledByCoreModules(
        "new-work-item",
        new Set(["work-dashboard"]),
      ),
    ).toBe(true);
    expect(
      isSearchCommandDisabledByCoreModules(
        "surprise-room",
        new Set(["room-deck"]),
      ),
    ).toBe(true);
    expect(
      isSearchCommandDisabledByCoreModules(
        "room-tool-terminals",
        new Set(["terminal-workspace"]),
      ),
    ).toBe(true);
    expect(
      isSearchCommandDisabledByCoreModules(
        "room-tool-routines",
        new Set(["routines-proactive"]),
      ),
    ).toBe(true);
    expect(
      isSearchCommandDisabledByCoreModules(
        "pair-phone",
        new Set(["companion-mesh"]),
      ),
    ).toBe(true);

    const unavailableCommands = buildSearchCommands("tenant_1", translate, {
      airgapAvailable: false,
      airgapEnabled: false,
    });
    expect(
      unavailableCommands.find((cmd) => cmd.id === "toggle-airgap"),
    ).toBeUndefined();

    const enabledCommands = buildSearchCommands("tenant_1", translate, {
      airgapAvailable: true,
      airgapEnabled: true,
    });
    expect(
      enabledCommands.find((cmd) => cmd.id === "toggle-airgap")?.detail,
    ).toBe(translate(airgapCapsuleMessages.commandToggleOffDetail));

    const disabledCommands = buildSearchCommands("tenant_1", translate, {
      airgapAvailable: true,
      airgapEnabled: false,
    });
    expect(
      disabledCommands.find((cmd) => cmd.id === "toggle-airgap")?.detail,
    ).toBe(translate(airgapCapsuleMessages.commandToggleOnDetail));
  });

  it("gates work-item-pair, work-item-story, who-is-speaking, and hearing secondary routes behind their Core Modules (#1205)", async () => {
    const cases = [
      {
        key: "work-item-pair" as const,
        moduleId: "work-dashboard" as const,
        path: "/t/tenant_1/dashboard/side-by-side",
        routePath: "/t/:tenantId/dashboard/side-by-side",
      },
      {
        key: "work-item-story" as const,
        moduleId: "work-dashboard" as const,
        path: "/t/tenant_1/work-items/wi_1",
        routePath: "/t/:tenantId/work-items/:workItemId",
      },
      {
        key: "who-is-speaking" as const,
        moduleId: "voice-transcription" as const,
        path: "/t/tenant_1/voices",
        routePath: "/t/:tenantId/voices",
      },
      {
        key: "hearing" as const,
        moduleId: "voice-transcription" as const,
        path: "/t/tenant_1/hearing",
        routePath: "/t/:tenantId/hearing",
      },
    ];

    for (const entry of cases) {
      const { Component } = await loadSecondaryRoute(entry.key);
      const { unmount } = render(
        <MemoryRouter initialEntries={[entry.path]}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <CoreModulesProvider
              accountId="acc_1"
              initialOverride={{ disabledIds: [entry.moduleId] }}
            >
              <Routes>
                <Route element={<Component />} path={entry.routePath} />
              </Routes>
            </CoreModulesProvider>
          </AirgapProvider>
        </MemoryRouter>,
      );

      expect(
        screen.getByTestId(`core-module-gate-${entry.moduleId}`),
      ).toBeInTheDocument();
      unmount();
    }
  });

  it("locks Reset to defaults against same-frame double clicks and guards search Escape during IME composition (#1768)", async () => {
    let resolveReset!: (previous: readonly "work-dashboard"[]) => void;
    const resetDefaultsSpy = vi.fn(
      () =>
        new Promise<readonly "work-dashboard"[]>((resolve) => {
          resolveReset = resolve;
        }),
    );

    render(
      <MemoryRouter initialEntries={["/t/tenant_1/settings/modules"]}>
        <AirgapProvider initialState={{ available: true, enabled: true }}>
          <CoreModulesProvider
            accountId="acc_1"
            initialOverride={{
              disabledIds: ["work-dashboard"],
              resetDefaults: resetDefaultsSpy,
            }}
          >
            <Routes>
              <Route
                element={<CoreModulesSettingsPage />}
                path="/t/:tenantId/settings/modules"
              />
            </Routes>
          </CoreModulesProvider>
        </AirgapProvider>
      </MemoryRouter>,
    );

    const resetBtn = screen.getByTestId("core-modules-reset");
    fireEvent.click(resetBtn);
    fireEvent.click(resetBtn);
    await waitFor(() => expect(resetDefaultsSpy).toHaveBeenCalledTimes(1));
    resolveReset(["work-dashboard"]);

    const searchInput = screen.getByTestId("core-modules-search");
    fireEvent.change(searchInput, { target: { value: "hud-ime" } });
    expect(searchInput).toHaveValue("hud-ime");

    // IME Escape (isComposing or keyCode 229) prevents default clear and preserves input value.
    const composingEsc = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    Object.defineProperty(composingEsc, "isComposing", { value: true });
    searchInput.dispatchEvent(composingEsc);
    expect(composingEsc.defaultPrevented).toBe(true);
    expect(searchInput).toHaveValue("hud-ime");

    const keyCode229Esc = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
      keyCode: 229,
    });
    searchInput.dispatchEvent(keyCode229Esc);
    expect(keyCode229Esc.defaultPrevented).toBe(true);
    expect(searchInput).toHaveValue("hud-ime");

    // Non-composing Escape clears the search input.
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput).toHaveValue("");
  });
});
