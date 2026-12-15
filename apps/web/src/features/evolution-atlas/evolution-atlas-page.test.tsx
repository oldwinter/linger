import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { subscribeTerminalTarget } from "@/features/herdr-core/terminal-navigation";
import {
  readExperimentalFeatures,
  setExperimentalFeatureEnabled,
} from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import {
  OPEN_ACTION_CENTER_EVENT,
  type OpenActionCenterEventDetail,
} from "@/features/rooms/action-center/action-center-events";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";

import { EvolutionAtlasPage } from "./evolution-atlas-page";
import { GENESIS_TELEMETRY } from "./evolution-manifest";
import {
  EVOLUTION_ATLAS_EXPLORED_KEY,
  EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY,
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

  it("renders v0.8.0 Genesis telemetry with interactive v0.6.0/v0.7.0/v0.8.0 ticks and starts with desktop inspector collapsed", () => {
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
      "v0.8.0 · NOW",
    );

    // Intermediate minor releases are never skipped and are keyboard-reachable buttons
    for (const label of ["PR #4", "v0.6.0", "v0.7.0", "v0.8.0"]) {
      const tick = screen.getByTestId(`evolution-spine-tick-${label}`);
      expect(tick).toHaveAttribute("role", "button");
      expect(tick).toHaveAttribute("tabindex", "0");
    }

    // Desktop Specimen Inspector starts collapsed for an unobstructed 6-column panoramic view
    expect(
      screen.queryByTestId("evolution-specimen-inspector"),
    ).not.toBeInTheDocument();

    // No card starts arbitrarily dimmed when collapsed
    expect(screen.getByTestId("atlas-node-living-wiki-diff")).toHaveAttribute(
      "data-causal-active",
      "true",
    );

    // Clicking any card opens the inspector and illuminates its causal chain
    fireEvent.click(
      screen.getByTestId("atlas-node-network-activity-telemetry"),
    );
    expect(
      screen.getByTestId("evolution-specimen-inspector"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("atlas-node-network-activity-telemetry"),
    ).toHaveAttribute("data-selected", "true");
    expect(
      screen.getByTestId("atlas-node-privacy-airlock-magpie"),
    ).toHaveAttribute("data-causal-active", "true");
    expect(screen.getByTestId("atlas-node-living-wiki-diff")).toHaveAttribute(
      "data-causal-active",
      "false",
    );
  });

  it("persists inspector pin preference and supports Escape collapse & I shortcut toggle", () => {
    const { unmount } = renderAtlas();

    // Open inspector via shortcut "i"
    fireEvent.keyDown(window, { key: "i" });
    expect(
      screen.getByTestId("evolution-specimen-inspector"),
    ).toBeInTheDocument();

    // Escape closes the open desktop inspector when no foreground modal is open
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByTestId("evolution-specimen-inspector"),
    ).not.toBeInTheDocument();

    // When a foreground modal dialog (such as Live Center drawer) is open,
    // Escape is yielded to the modal instead of collapsing the inspector
    fireEvent.click(screen.getByTestId("atlas-node-automation-wave2-events"));
    const modal = document.createElement("section");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    try {
      const escEvent = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Escape",
      });
      window.dispatchEvent(escEvent);
      expect(escEvent.defaultPrevented).toBe(false);
      expect(
        screen.getByTestId("evolution-specimen-inspector"),
      ).toBeInTheDocument();
    } finally {
      modal.remove();
    }

    // Pin the inspector and verify persistence across remounts
    const pinButton = screen.getByTestId("evolution-inspector-pin");
    fireEvent.click(pinButton);
    expect(pinButton).toHaveAttribute("aria-pressed", "true");
    expect(
      window.localStorage.getItem(EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY),
    ).toBe("pinned");

    // Remounting opens the inspector automatically when pinned
    unmount();
    renderAtlas();
    expect(screen.getByTestId("evolution-specimen-inspector")).toHaveAttribute(
      "data-pinned",
      "true",
    );

    // Closing via inspector close button collapses and unpins cleanly
    fireEvent.click(screen.getByTestId("evolution-inspector-close"));
    expect(
      screen.queryByTestId("evolution-specimen-inspector"),
    ).not.toBeInTheDocument();
    expect(
      window.localStorage.getItem(EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY),
    ).toBe("collapsed");
  });

  it("scrolls the desktop epoch section (not hidden mobile DOM) when clicking I–V and spine ticks", () => {
    renderAtlas();

    const desktopHorizon = screen.getByTestId("epoch-section-desktop-horizon");
    const mobileHorizon = screen.getByTestId("epoch-section-mobile-horizon");
    const desktopScrollSpy = vi.fn();
    const mobileScrollSpy = vi.fn();
    desktopHorizon.scrollIntoView = desktopScrollSpy;
    mobileHorizon.scrollIntoView = mobileScrollSpy;

    // Simulate desktop visibility (desktop has offsetParent, mobile is display:none -> null)
    Object.defineProperty(desktopHorizon, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });
    Object.defineProperty(mobileHorizon, "offsetParent", {
      configurable: true,
      get: () => null,
    });

    fireEvent.click(screen.getByTestId("evolution-epoch-jump-horizon"));
    expect(desktopScrollSpy).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    });
    expect(mobileScrollSpy).not.toHaveBeenCalled();

    // Clicking a spine version tick scrolls to and focuses the matching milestone
    const v07Node = screen.getByTestId("atlas-node-point-chat-screen-pointer");
    const nodeScrollSpy = vi.fn();
    v07Node.scrollIntoView = nodeScrollSpy;
    Object.defineProperty(v07Node, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });

    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.7.0"));
    expect(nodeScrollSpy).toHaveBeenCalled();
    expect(v07Node).toHaveAttribute("data-selected", "true");
  });

  it("tracks dynamic running desktop and app-bundle versions on the genesis ruler without dropping prior minors", async () => {
    const win = window as unknown as {
      lingerDesktop?: {
        version?: string;
        update?: { getInfo?: () => Promise<{ appVersion?: string }> };
      };
    };
    const previous = win.lingerDesktop;
    win.lingerDesktop = {
      version: "0.8.0",
      update: {
        getInfo: vi.fn(async () => ({ appVersion: "0.8.2" })),
      },
    };
    try {
      renderAtlas();
      expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
        "v0.8.0 · NOW",
      );
      await vi.waitFor(() => {
        expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
          "v0.8.2 · NOW",
        );
      });
      expect(
        screen.getByTestId("evolution-spine-tick-v0.6.0"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-tick-v0.7.0"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-tick-v0.8.0"),
      ).toBeInTheDocument();
    } finally {
      win.lingerDesktop = previous;
    }
  });

  it("deduplicates desktop lineage headers, collapses empty columns and empty epochs when filtered, and resets scrollLeft", () => {
    renderAtlas();

    // Mobile wrapping chip bar stays hidden on desktop (no double bar)
    const mobileBar = screen.getByTestId("evolution-lineage-filter-bar");
    expect(mobileBar).toHaveClass("lg:hidden");

    const desktopMatrix = screen.getByTestId("evolution-strata-desktop");
    expect(desktopMatrix).toHaveClass("overflow-x-auto");
    desktopMatrix.scrollLeft = 180;

    // Filter to Knowledge (which has no open Horizon PRs) via integrated desktop column header
    fireEvent.click(screen.getByTestId("lineage-column-knowledge"));
    const focused = screen.getByTestId("evolution-strata-desktop");
    expect(focused).toHaveAttribute("data-focused-lineage", "knowledge");
    expect(
      screen.getByTestId("atlas-node-living-wiki-diff"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-airgap-core-modules"),
    ).not.toBeInTheDocument();
    // Empty Era V row is omitted when filtered lineage has 0 Horizon nodes
    expect(
      screen.queryByTestId("epoch-section-desktop-horizon"),
    ).not.toBeInTheDocument();

    // Returning to All lineages restores full 6-column view and resets horizontal scroll
    fireEvent.click(screen.getByTestId("lineage-column-all"));
    const restoredMatrix = screen.getByTestId("evolution-strata-desktop");
    expect(restoredMatrix).not.toHaveAttribute("data-focused-lineage");
    expect(restoredMatrix.scrollLeft).toBe(0);
    expect(
      screen.getByTestId("epoch-section-desktop-horizon"),
    ).toBeInTheDocument();
  });

  it("syncs causal trail clicks with canvas scrolling and top epoch highlight, and formats PR numbers without commas", () => {
    renderAtlas();

    // Horizon PR #1385 renders without a thousands comma ("#1385", never "#1,385")
    fireEvent.click(
      screen.getByTestId("atlas-node-horizon-pluggable-im-channels"),
    );
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    expect(
      within(inspector).getByTestId("evolution-primary-cta"),
    ).toHaveTextContent("Inspect PR #1385 on GitHub");
    expect(inspector.textContent).not.toContain("#1,385");
    expect(screen.getByTestId("evolution-epoch-jump-horizon")).toHaveAttribute(
      "aria-current",
      "true",
    );

    // Clicking an ancestor in Era III scrolls the ancestor card into view and updates active epoch
    const ancestorCard = screen.getByTestId("atlas-node-android-hybrid-v2");
    const scrollSpy = vi.fn();
    ancestorCard.scrollIntoView = scrollSpy;
    Object.defineProperty(ancestorCard, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });

    fireEvent.click(
      within(inspector).getByTestId("evolution-trail-pill-android-hybrid-v2"),
    );
    expect(ancestorCard).toHaveAttribute("data-selected", "true");
    expect(scrollSpy).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
      inline: "nearest",
    });
    expect(screen.getByTestId("evolution-epoch-jump-airlock")).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("converges empty-search reset buttons and keeps card accessible names free of duplicated version text", () => {
    renderAtlas();

    // Recent delta card accessible name does not duplicate version (e.g. "v0.8.0 v0.8.0")
    const v08Card = screen.getByTestId("atlas-node-automation-wave2-events");
    expect(v08Card.textContent).not.toMatch(/v0\.8\.0\s+v0\.8\.0/u);
    expect(
      screen.getByTestId("atlas-delta-dot-automation-wave2-events"),
    ).toHaveAttribute("aria-hidden", "true");

    // Search with no matches shows a single reset CTA in the empty state + dedicated Clear search icon
    const search = screen.getByTestId("evolution-atlas-search");
    fireEvent.change(search, { target: { value: "zz-no-such-milestone-zz" } });
    expect(screen.getByTestId("evolution-empty-state")).toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-reset-filters"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("evolution-clear-search")).toHaveAttribute(
      "aria-label",
      "Clear search",
    );
    expect(screen.getAllByRole("button", { name: "Reset" })).toHaveLength(1);
  });

  it("filters by keyboard 1-6, toggles Horizon & Recent pulse, and supports arrow navigation & explored persistence", () => {
    renderAtlas();

    expect(
      screen.getByTestId("atlas-node-horizon-pluggable-im-channels"),
    ).toBeInTheDocument();

    // Toggle Horizon off
    fireEvent.click(screen.getByTestId("evolution-filter-horizon"));
    expect(
      screen.queryByTestId("atlas-node-horizon-pluggable-im-channels"),
    ).not.toBeInTheDocument();

    // Re-enable Horizon via Escape reset (when inspector is collapsed)
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByTestId("atlas-node-horizon-pluggable-im-channels"),
    ).toBeInTheDocument();

    // Press "4" to isolate Code Workbench lineage
    fireEvent.keyDown(window, { key: "4" });
    expect(
      screen.getByTestId("atlas-node-herdr-terminal-workbench"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-living-wiki-diff"),
    ).not.toBeInTheDocument();

    // Toggle Recent pulse filter -> shows v0.7.0 / v0.8.0 milestones, hides v0.6.0 & v0.1.0
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("evolution-filter-delta"));
    expect(
      screen.getByTestId("atlas-node-automation-wave2-events"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("atlas-node-horizon-another-me-crew"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-simple-expert-modes"),
    ).not.toBeInTheDocument();

    // Reset, select Genesis anchor, arrow down, and persist manual explored state
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("atlas-node-herdr-my-rules"));
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByTestId("atlas-node-needs-you-inbox")).toHaveAttribute(
      "data-selected",
      "true",
    );

    const inspector = screen.getByTestId("evolution-specimen-inspector");
    fireEvent.click(within(inspector).getByTestId("evolution-toggle-explored"));
    expect(window.localStorage.getItem(EVOLUTION_ATLAS_EXPLORED_KEY)).toContain(
      "needs-you-inbox",
    );
  });

  it("shows dynamic Labs CTA copy (Enable vs Try it now) and guards Simple mode", () => {
    // 1) Labs OFF in Expert mode -> "Enable in Labs & try", clicking enables & navigates
    const first = renderAtlas({ simpleMode: false });
    fireEvent.click(screen.getByTestId("atlas-node-live-studio-bot-fm"));
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    const cta = within(inspector).getByTestId("evolution-primary-cta");
    expect(cta).toHaveTextContent("Enable in Labs & try");
    fireEvent.click(cta);
    expect(readExperimentalFeatures("acc_1")["live-studio"]).toBe(true);
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "/t/ten_1/studio",
    );
    first.unmount();

    // 2) Labs ON in Expert mode -> "Try it now" for both Live Studio and World Radio
    setExperimentalFeatureEnabled("acc_1", "voice-companion-bot-fm", true);
    const second = renderAtlas({ simpleMode: false });
    fireEvent.click(screen.getByTestId("atlas-node-live-studio-bot-fm"));
    expect(
      within(screen.getByTestId("evolution-specimen-inspector")).getByTestId(
        "evolution-primary-cta",
      ),
    ).toHaveTextContent("Try it now");
    fireEvent.click(screen.getByTestId("atlas-node-world-radio-compact-tabs"));
    expect(
      within(screen.getByTestId("evolution-specimen-inspector")).getByTestId(
        "evolution-primary-cta",
      ),
    ).toHaveTextContent("Try it now");
    second.unmount();
    window.localStorage.clear();

    // 3) Simple mode keeps Labs untouched and routes gently to Labs settings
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

  it("routes calibrated CTAs accurately including Agent Package v2, Knowledge Vaults + Checkup, My Helpers, and in-place Live Center overlay", () => {
    // 1) Agent Package v2 -> /settings/data
    const r1 = renderAtlas();
    fireEvent.click(screen.getByTestId("atlas-node-horizon-agent-migration"));
    fireEvent.click(
      within(screen.getByTestId("evolution-specimen-inspector")).getByTestId(
        "evolution-primary-cta",
      ),
    );
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "/t/ten_1/settings/data",
    );
    r1.unmount();

    // 2) Zero-Copy Vaults & Model Checkup -> dual CTAs (/settings/knowledge-vaults + /settings/models?checkup=open)
    const r2 = renderAtlas();
    fireEvent.click(
      screen.getByTestId("atlas-node-local-vaults-health-checkup"),
    );
    const insp2 = screen.getByTestId("evolution-specimen-inspector");
    expect(
      within(insp2).getByTestId("evolution-primary-cta"),
    ).toHaveTextContent("Open Knowledge Vaults");
    expect(
      within(insp2).getByTestId("evolution-secondary-cta"),
    ).toHaveTextContent("Open Model Checkup");
    fireEvent.click(within(insp2).getByTestId("evolution-secondary-cta"));
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "/t/ten_1/settings/models?checkup=open",
    );
    r2.unmount();

    // 3) My Helpers in Expert mode shows gentle notice + dispatches linger:new-helper in-place
    const helperSpy = vi.fn();
    window.addEventListener("linger:new-helper", helperSpy);
    const terminalSpy = vi.fn();
    const offTerminal = subscribeTerminalTarget(terminalSpy);
    let capturedActionCenterDetail: OpenActionCenterEventDetail | undefined;
    const actionCenterSpy = vi.fn((event: Event) => {
      capturedActionCenterDetail = (
        event as CustomEvent<OpenActionCenterEventDetail>
      ).detail;
    });
    window.addEventListener(OPEN_ACTION_CENTER_EVENT, actionCenterSpy);

    try {
      const r3 = renderAtlas({ simpleMode: false });
      fireEvent.click(screen.getByTestId("atlas-node-horizon-my-helpers"));
      const insp3 = screen.getByTestId("evolution-specimen-inspector");
      expect(
        within(insp3).getByTestId("evolution-expert-helpers-note"),
      ).toBeInTheDocument();
      fireEvent.click(within(insp3).getByTestId("evolution-primary-cta"));
      expect(helperSpy).toHaveBeenCalledOnce();

      // Terminal workbench CTA
      fireEvent.click(
        screen.getByTestId("atlas-node-herdr-terminal-workbench"),
      );
      fireEvent.click(within(insp3).getByTestId("evolution-primary-cta"));
      expect(terminalSpy).toHaveBeenCalledOnce();

      // Needs You Live Center CTA requests in-place overlay presentation
      fireEvent.click(screen.getByTestId("atlas-node-needs-you-inbox"));
      fireEvent.click(within(insp3).getByTestId("evolution-primary-cta"));
      expect(actionCenterSpy).toHaveBeenCalledOnce();
      expect(capturedActionCenterDetail).toEqual({
        presentation: "overlay",
        tab: "needs-you",
      });
      r3.unmount();
    } finally {
      window.removeEventListener("linger:new-helper", helperSpy);
      offTerminal();
      window.removeEventListener(OPEN_ACTION_CENTER_EVENT, actionCenterSpy);
    }
  });
});
