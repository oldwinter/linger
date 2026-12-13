import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { subscribeTerminalTarget } from "@/features/herdr-core/terminal-navigation";
import { readExperimentalFeatures } from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { OPEN_ACTION_CENTER_EVENT } from "@/features/rooms/action-center/action-center-events";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";

import { EvolutionAtlasPage } from "./evolution-atlas-page";
import { GENESIS_TELEMETRY } from "./evolution-manifest";
import {
  EVOLUTION_ATLAS_EXPLORED_KEY,
  EVOLUTION_ATLAS_SEEN_VERSION_KEY,
  hasUnseenEvolutionPulse,
} from "./evolution-atlas-storage";

function RouteProbe() {
  const location = useLocation();
  return (
    <div data-testid="route-probe">
      {location.pathname}
      {location.search}
    </div>
  );
}

function renderAtlas({
  simpleMode = false,
  initialEntry = "/t/ten_1/evolution",
}: {
  readonly simpleMode?: boolean;
  readonly initialEntry?: string;
} = {}) {
  const modeValue = simpleMode
    ? ({ simple: true } as unknown as Parameters<
        typeof InterfaceContext.Provider
      >[0]["value"])
    : null;
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <InterfaceContext value={modeValue}>
        <ExperimentalFeaturesProvider accountId="acc_1">
          <Routes>
            <Route
              element={<EvolutionAtlasPage />}
              path="/t/:tenantId/evolution"
            />
            <Route element={<RouteProbe />} path="*" />
          </Routes>
        </ExperimentalFeaturesProvider>
      </InterfaceContext>
    </MemoryRouter>,
  );
}

describe("EvolutionAtlasPage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("renders Genesis telemetry, marks the atlas edition as seen, and highlights causal chains", () => {
    expect(hasUnseenEvolutionPulse()).toBe(true);

    renderAtlas();

    expect(hasUnseenEvolutionPulse()).toBe(false);
    expect(
      window.localStorage.getItem(EVOLUTION_ATLAS_SEEN_VERSION_KEY),
    ).toBeTruthy();

    const strip = screen.getByTestId("evolution-genesis-strip");
    expect(strip).toHaveTextContent("simplexai-labs/linger");
    expect(strip).toHaveTextContent("@edc9f5de");
    expect(strip).toHaveTextContent("oldwinter/linger");
    expect(strip).toHaveTextContent(
      GENESIS_TELEMETRY.forkExclusiveCommits.toLocaleString(),
    );
    expect(strip).toHaveTextContent(String(GENESIS_TELEMETRY.upstreamSyncs));
    expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
      "v0.6.0 · NOW",
    );

    // Default focused node is Network Activity & Full Telemetry; its ancestors
    // stay causally illuminated while unrelated nodes dim.
    expect(
      screen.getByTestId("atlas-node-network-activity-telemetry"),
    ).toHaveAttribute("data-selected", "true");
    expect(
      screen.getByTestId("atlas-node-privacy-airlock-magpie"),
    ).toHaveAttribute("data-causal-active", "true");
    expect(screen.getByTestId("atlas-node-omlx-silicon-24gb")).toHaveAttribute(
      "data-causal-active",
      "true",
    );
    expect(screen.getByTestId("atlas-node-living-wiki-diff")).toHaveAttribute(
      "data-causal-active",
      "false",
    );
  });

  it("tracks dynamic running desktop and app-bundle versions on the genesis ruler", async () => {
    const win = window as unknown as {
      lingerDesktop?: {
        version?: string;
        update?: { getInfo?: () => Promise<{ appVersion?: string }> };
      };
    };
    const previous = win.lingerDesktop;
    win.lingerDesktop = {
      version: "0.7.0",
      update: {
        getInfo: vi.fn(async () => ({ appVersion: "0.7.2" })),
      },
    };
    try {
      renderAtlas();
      expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
        "v0.7.0 · NOW",
      );
      await vi.waitFor(() => {
        expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
          "v0.7.2 · NOW",
        );
      });
    } finally {
      win.lingerDesktop = previous;
    }
  });

  it("renders full non-truncated wrapping lineage filter chips and horizontal-scroll orbital tracks", () => {
    renderAtlas();

    const filterBar = screen.getByTestId("evolution-lineage-filter-bar");
    expect(filterBar).toHaveClass("flex-wrap");
    expect(filterBar).not.toHaveClass("lg:hidden");
    expect(
      within(filterBar).getByTestId("evolution-lineage-chip-sovereignty"),
    ).toHaveTextContent("Sovereignty");
    expect(
      within(filterBar).getByTestId("evolution-lineage-chip-horizon"),
    ).toHaveTextContent("Cross-Device");

    // Clicking a chip filters the map without hiding the other chips.
    fireEvent.click(
      within(filterBar).getByTestId("evolution-lineage-chip-sovereignty"),
    );
    expect(
      screen.getByTestId("atlas-node-airgap-core-modules"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-living-wiki-diff"),
    ).not.toBeInTheDocument();

    // Reset via All lineages chip to verify full orbital matrix & card overflow guards.
    fireEvent.click(
      within(filterBar).getByTestId("evolution-lineage-chip-all"),
    );
    const desktopMatrix = screen.getByTestId("evolution-strata-desktop");
    expect(desktopMatrix).toHaveClass("overflow-x-auto");
    const liveStudioCard = screen.getByTestId("atlas-node-live-studio-bot-fm");
    expect(liveStudioCard).toHaveClass("overflow-hidden", "min-w-0");
  });

  it("filters by lineage via column click and keyboard 1-6, and toggles Horizon & Delta filters", () => {
    renderAtlas();

    expect(
      screen.getByTestId("atlas-node-horizon-another-me-crew"),
    ).toBeInTheDocument();

    // Toggle Horizon off
    fireEvent.click(screen.getByTestId("evolution-filter-horizon"));
    expect(
      screen.queryByTestId("atlas-node-horizon-another-me-crew"),
    ).not.toBeInTheDocument();

    // Re-enable Horizon via Escape reset
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByTestId("atlas-node-horizon-another-me-crew"),
    ).toBeInTheDocument();

    // Press "4" to isolate Code Workbench lineage
    fireEvent.keyDown(window, { key: "4" });
    expect(
      screen.getByTestId("atlas-node-herdr-terminal-workbench"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-living-wiki-diff"),
    ).not.toBeInTheDocument();

    // Toggle Recent pulse filter
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("evolution-filter-delta"));
    expect(
      screen.getByTestId("atlas-node-simple-expert-modes"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-herdr-my-rules"),
    ).not.toBeInTheDocument();
  });

  it("supports keyboard arrow navigation and manual explored toggling", () => {
    renderAtlas();

    // Select Genesis anchor node, then press ArrowDown to move along the lineage.
    fireEvent.click(screen.getByTestId("atlas-node-herdr-my-rules"));
    expect(screen.getByTestId("atlas-node-herdr-my-rules")).toHaveAttribute(
      "data-selected",
      "true",
    );

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByTestId("atlas-node-needs-you-inbox")).toHaveAttribute(
      "data-selected",
      "true",
    );

    // Toggle explored manually and confirm persistence
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    const toggleBtn = within(inspector).getByTestId(
      "evolution-toggle-explored",
    );
    fireEvent.click(toggleBtn);
    expect(window.localStorage.getItem(EVOLUTION_ATLAS_EXPLORED_KEY)).toContain(
      "needs-you-inbox",
    );
  });

  it("enables Labs feature and navigates in Expert mode, while guarding Simple mode", () => {
    const { unmount } = renderAtlas({ simpleMode: false });

    fireEvent.click(screen.getByTestId("atlas-node-live-studio-bot-fm"));
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    const cta = within(inspector).getByTestId("evolution-primary-cta");
    expect(cta).toHaveTextContent("Enable in Labs & try");

    fireEvent.click(cta);
    expect(readExperimentalFeatures("acc_1")["live-studio"]).toBe(true);
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "/t/ten_1/studio",
    );

    unmount();
    window.localStorage.clear();

    // In Simple mode, Labs stays untouched and routes gently to Labs settings.
    renderAtlas({ simpleMode: true });
    fireEvent.click(screen.getByTestId("atlas-node-live-studio-bot-fm"));
    const simpleInspector = screen.getByTestId("evolution-specimen-inspector");
    expect(
      within(simpleInspector).getByTestId("evolution-simple-lab-note"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(simpleInspector).getByTestId("evolution-primary-cta"),
    );
    expect(readExperimentalFeatures("acc_1")["live-studio"]).toBe(false);
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "/t/ten_1/settings/labs",
    );
  });

  it("dispatches terminal and Live Center actions directly from specimen CTA", () => {
    const terminalSpy = vi.fn();
    const offTerminal = subscribeTerminalTarget(terminalSpy);
    const actionCenterSpy = vi.fn();
    window.addEventListener(OPEN_ACTION_CENTER_EVENT, actionCenterSpy);

    try {
      renderAtlas();

      fireEvent.click(
        screen.getByTestId("atlas-node-herdr-terminal-workbench"),
      );
      const inspector = screen.getByTestId("evolution-specimen-inspector");
      fireEvent.click(within(inspector).getByTestId("evolution-primary-cta"));
      expect(terminalSpy).toHaveBeenCalledOnce();

      fireEvent.click(screen.getByTestId("atlas-node-needs-you-inbox"));
      fireEvent.click(within(inspector).getByTestId("evolution-primary-cta"));
      expect(actionCenterSpy).toHaveBeenCalledOnce();
    } finally {
      offTerminal();
      window.removeEventListener(OPEN_ACTION_CENTER_EVENT, actionCenterSpy);
    }
  });
});
