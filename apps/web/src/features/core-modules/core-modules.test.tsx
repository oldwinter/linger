import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { EXPERIMENTAL_FEATURE_IDS } from "@/features/labs/experimental-features";
import { airgapCapsuleMessages } from "@/features/airgap/airgap-capsule.messages";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { buildSearchCommands } from "@/features/search/global-search-model";
import { translate } from "@/i18n/language";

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
    render(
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
});
