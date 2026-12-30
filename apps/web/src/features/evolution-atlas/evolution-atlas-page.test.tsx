import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { subscribeTerminalTarget } from "@/features/herdr-core/terminal-navigation";
import { readExperimentalFeatures } from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import {
  OPEN_ACTION_CENTER_EVENT,
  type OpenActionCenterEventDetail,
} from "@/features/rooms/action-center/action-center-events";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import milestonesZh from "@/i18n/locales/lingerx/atlas-milestones.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import { EvolutionAtlasPage } from "./evolution-atlas-page";
import * as evolutionReleaseVideos from "./evolution-release-videos";
import rawReleaseVideosManifest from "./evolution-release-videos.manifest.json";
import { setSkipEvolutionStrataCanvasForTest } from "./evolution-strata-canvas";
import { EvolutionGenesisStrip } from "./evolution-genesis-strip";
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

function getActiveSpineTickLabels(): string[] {
  return Array.from(
    document.querySelectorAll(
      '[data-testid^="evolution-spine-tick-"][data-active="true"]',
    ),
  ).map((element) =>
    (element.getAttribute("data-testid") ?? "").replace(
      "evolution-spine-tick-",
      "",
    ),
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
    resetLanguageForTest();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("persists inspector pin preference and supports Escape collapse, IME keyCode 229 guard, & I shortcut toggle", () => {
    expect(hasUnseenEvolutionPulse()).toBe(true);
    const { unmount } = renderAtlas();
    expect(hasUnseenEvolutionPulse()).toBe(false);
    expect(
      window.localStorage.getItem(EVOLUTION_ATLAS_SEEN_VERSION_KEY),
    ).toBeTruthy();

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

    // IME Escape (keyCode 229) keeps pinned inspector open; real Escape closes and clears pin.
    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    expect(
      screen.getByTestId("evolution-specimen-inspector"),
    ).toBeInTheDocument();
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

  it("scrolls the desktop epoch section (not hidden mobile DOM) when clicking I–IV and spine ticks including v0.9.0–v0.17.0", () => {
    renderAtlas();

    const desktopCraft = screen.getByTestId("epoch-section-desktop-craft");
    const mobileCraft = screen.getByTestId("epoch-section-mobile-craft");
    const desktopScrollSpy = vi.fn();
    const mobileScrollSpy = vi.fn();
    desktopCraft.scrollIntoView = desktopScrollSpy;
    mobileCraft.scrollIntoView = mobileScrollSpy;

    // Simulate desktop visibility (desktop has offsetParent, mobile is display:none -> null)
    Object.defineProperty(desktopCraft, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });
    Object.defineProperty(mobileCraft, "offsetParent", {
      configurable: true,
      get: () => null,
    });

    fireEvent.click(screen.getByTestId("evolution-epoch-jump-craft"));
    expect(desktopScrollSpy).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    });
    expect(mobileScrollSpy).not.toHaveBeenCalled();

    // Clicking v0.9.0 and v0.10.0 spine ticks scrolls to and focuses the matching milestones
    const v09Node = screen.getByTestId("atlas-node-personal-suite-plan-a-v09");
    const v09ScrollSpy = vi.fn();
    v09Node.scrollIntoView = v09ScrollSpy;
    Object.defineProperty(v09Node, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });

    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.9.0"));
    expect(v09ScrollSpy).toHaveBeenCalled();
    expect(v09Node).toHaveAttribute("data-selected", "true");

    const v10Node = screen.getByTestId(
      "atlas-node-horizon-phase2-resource-manager",
    );
    const v10ScrollSpy = vi.fn();
    v10Node.scrollIntoView = v10ScrollSpy;
    Object.defineProperty(v10Node, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });

    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.10.0"));
    expect(v10ScrollSpy).toHaveBeenCalled();
    expect(v10Node).toHaveAttribute("data-selected", "true");

    const v11Node = screen.getByTestId(
      "atlas-node-ios-swift-android-local-v011",
    );
    const v11ScrollSpy = vi.fn();
    v11Node.scrollIntoView = v11ScrollSpy;
    Object.defineProperty(v11Node, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });

    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.11.0"));
    expect(v11ScrollSpy).toHaveBeenCalled();
    expect(v11Node).toHaveAttribute("data-selected", "true");

    const v12Node = screen.getByTestId(
      "atlas-node-local-models-voice-gateway-v012",
    );
    const v12ScrollSpy = vi.fn();
    v12Node.scrollIntoView = v12ScrollSpy;
    Object.defineProperty(v12Node, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });

    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.12.0"));
    expect(v12ScrollSpy).toHaveBeenCalled();
    expect(v12Node).toHaveAttribute("data-selected", "true");

    const v13Node = screen.getByTestId(
      "atlas-node-multimodal-hub-hardware-fit-v013",
    );
    const v13ScrollSpy = vi.fn();
    v13Node.scrollIntoView = v13ScrollSpy;
    Object.defineProperty(v13Node, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });

    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.13.0"));
    expect(v13ScrollSpy).toHaveBeenCalled();
    expect(v13Node).toHaveAttribute("data-selected", "true");

    const storage = screen.getByTestId("atlas-node-model-storage-v014");
    storage.scrollIntoView = vi.fn();
    Object.defineProperty(storage, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.14.0"));
    expect(storage.scrollIntoView).toHaveBeenCalled();
    expect(storage).toHaveAttribute("data-selected", "true");

    const opsCanvas = screen.getByTestId("atlas-node-agent-ops-canvas-v015");
    opsCanvas.scrollIntoView = vi.fn();
    Object.defineProperty(opsCanvas, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.15.0"));
    expect(opsCanvas.scrollIntoView).toHaveBeenCalled();
    expect(opsCanvas).toHaveAttribute("data-selected", "true");

    const gatewayThemeSync = screen.getByTestId(
      "atlas-node-standalone-gateway-theme-airgap-sync-v0166",
    );
    gatewayThemeSync.scrollIntoView = vi.fn();
    Object.defineProperty(gatewayThemeSync, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.16.6"));
    expect(gatewayThemeSync.scrollIntoView).toHaveBeenCalled();
    expect(gatewayThemeSync).toHaveAttribute("data-selected", "true");

    const selfHostedV17 = screen.getByTestId(
      "atlas-node-self-hosted-models-reuse-vlm-recovery-v017",
    );
    selfHostedV17.scrollIntoView = vi.fn();
    Object.defineProperty(selfHostedV17, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.17.0"));
    expect(selfHostedV17.scrollIntoView).toHaveBeenCalled();
    expect(selfHostedV17).toHaveAttribute("data-selected", "true");
  });

  it("tracks dynamic running desktop and app-bundle versions on the genesis ruler and focuses the latest Era IV node for unmapped future versions (#1676)", async () => {
    const win = window as unknown as {
      lingerDesktop?: {
        version?: string;
        update?: { getInfo?: () => Promise<{ appVersion?: string }> };
      };
    };
    const previous = win.lingerDesktop;
    win.lingerDesktop = {
      version: "0.15.0",
      update: {
        getInfo: vi.fn(async () => ({ appVersion: "0.18.0" })),
      },
    };
    try {
      renderAtlas();
      expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
        "v0.15.0 · NOW",
      );
      await vi.waitFor(() => {
        expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
          "v0.18.0 · NOW",
        );
      });
      expect(
        screen.getByTestId("evolution-spine-tick-v0.10.0"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-tick-v0.11.0"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-tick-v0.12.0"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-tick-v0.13.0"),
      ).toBeInTheDocument();

      expect(
        screen.getByTestId("evolution-spine-tick-v0.14.0"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-tick-v0.15.0"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-tick-v0.16.6"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-tick-v0.17.0"),
      ).toBeInTheDocument();
      // Unmapped future ticks fall back to the last Era IV milestone.
      fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.18.0"));
      expect(
        screen.getByTestId(
          "atlas-node-long-context-compaction-breaker-isolation-v017",
        ),
      ).toHaveAttribute("data-selected", "true");
      expect(
        screen.getByTestId("atlas-node-network-activity-telemetry"),
      ).not.toHaveAttribute("data-selected", "true");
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

    // Filter to Knowledge (which has no Era II Silicon nodes) via integrated desktop column header
    fireEvent.click(screen.getByTestId("lineage-column-knowledge"));
    const focused = screen.getByTestId("evolution-strata-desktop");
    expect(focused).toHaveAttribute("data-focused-lineage", "knowledge");
    expect(
      screen.getByTestId("atlas-node-living-wiki-diff"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-airgap-core-modules"),
    ).not.toBeInTheDocument();
    // Empty Era V row stays omitted when no open Horizon PRs exist
    expect(
      screen.queryByTestId("epoch-section-desktop-horizon"),
    ).not.toBeInTheDocument();

    // Returning to All lineages restores full 6-column view and resets horizontal scroll
    fireEvent.click(screen.getByTestId("lineage-column-all"));
    const restoredMatrix = screen.getByTestId("evolution-strata-desktop");
    expect(restoredMatrix).not.toHaveAttribute("data-focused-lineage");
    expect(restoredMatrix.scrollLeft).toBe(0);
    expect(
      screen.getByTestId("epoch-section-desktop-craft"),
    ).toBeInTheDocument();
  });

  it("syncs causal trail clicks with canvas scrolling and top epoch highlight, and formats PR numbers without commas", () => {
    renderAtlas();

    // Shipped PR #1507 renders in Era IV without a thousands comma ("#1507", never "#1,507")
    fireEvent.click(
      screen.getByTestId("atlas-node-horizon-phase2-resource-manager"),
    );
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    expect(inspector.textContent).toContain("#1507");
    expect(inspector.textContent).not.toContain("#1,507");
    expect(screen.getByTestId("evolution-epoch-jump-craft")).toHaveAttribute(
      "aria-current",
      "true",
    );

    // Clicking an ancestor in Era III scrolls the ancestor card into view and updates active epoch
    const ancestorCard = screen.getByTestId(
      "atlas-node-privacy-airlock-magpie",
    );
    const scrollSpy = vi.fn();
    ancestorCard.scrollIntoView = scrollSpy;
    Object.defineProperty(ancestorCard, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });

    fireEvent.click(
      within(inspector).getByTestId(
        "evolution-trail-pill-privacy-airlock-magpie",
      ),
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

    // Recent delta card accessible name does not duplicate version (e.g. "v0.17.0 v0.17.0")
    const v170Card = screen.getByTestId(
      "atlas-node-self-hosted-models-reuse-vlm-recovery-v017",
    );
    expect(v170Card.textContent).not.toMatch(/v0\.17\.0\s+v0\.17\.0/u);
    expect(
      screen.getByTestId(
        "atlas-delta-dot-self-hosted-models-reuse-vlm-recovery-v017",
      ),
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

  it("filters by keyboard 1-6, hides Horizon controls when zero open PRs remain, toggles Recent pulse, and supports arrow navigation & explored persistence", () => {
    renderAtlas();

    expect(
      screen.getByTestId("atlas-node-horizon-phase2-resource-manager"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-filter-horizon"),
    ).not.toBeInTheDocument();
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

    // Recent pulse keeps the latest 2026-12-31 release wave (v0.17.0).
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("evolution-filter-delta"));
    expect(
      screen.getByTestId(
        "atlas-node-self-hosted-models-reuse-vlm-recovery-v017",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("atlas-node-omlx-wave2-sampling-bench-idle-ttl-v017"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("atlas-node-mobile-pulse-brief-vocab-wiki-v017"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId(
        "atlas-node-long-context-compaction-breaker-isolation-v017",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId(
        "atlas-node-standalone-gateway-theme-airgap-sync-v0166",
      ),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-standalone-gateway-live-language-v0165"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(
        "atlas-node-standalone-gateway-mode-readiness-v0164",
      ),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-standalone-gateway-setup-launch-v0163"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-personal-pulse-v2-ui-v0162"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-html-artifact-preview-workbench-v0161"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-artifact-diff-offline-export-v016"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-agent-ops-canvas-v015"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-model-storage-v014"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-multimodal-hub-hardware-fit-v013"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-local-models-voice-gateway-v012"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-ios-swift-android-local-v011"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-horizon-phase2-resource-manager"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-personal-suite-plan-a-v09"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("atlas-node-automation-wave2-events"),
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

  it("enables Labs on click in Expert mode and guards Simple mode from mutating Labs", () => {
    const first = renderAtlas({ simpleMode: false });
    fireEvent.click(screen.getByTestId("atlas-node-live-studio-bot-fm"));
    fireEvent.click(
      within(screen.getByTestId("evolution-specimen-inspector")).getByTestId(
        "evolution-primary-cta",
      ),
    );
    expect(readExperimentalFeatures("acc_1")["live-studio"]).toBe(true);
    expect(screen.getByTestId("route-probe")).toHaveTextContent(
      "/t/ten_1/studio",
    );
    first.unmount();
    window.localStorage.clear();

    renderAtlas({ simpleMode: true });
    fireEvent.click(screen.getByTestId("atlas-node-live-studio-bot-fm"));
    const simpleInspector = screen.getByTestId("evolution-specimen-inspector");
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

  it("opens the localized v0.17.0 milestone and matches raw release-film manifest entries without borrowing from earlier minor releases", async () => {
    setSkipEvolutionStrataCanvasForTest(true);
    await setLanguage("zh-CN");
    window.localStorage.setItem(
      EVOLUTION_ATLAS_SEEN_VERSION_KEY,
      "0.16.6.20261229",
    );
    expect(hasUnseenEvolutionPulse()).toBe(true);
    renderAtlas();
    expect(hasUnseenEvolutionPulse()).toBe(false);
    fireEvent.click(screen.getByTestId("evolution-inspector-toggle"));
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    const copy = milestonesZh.atlasMilestones;
    expect(inspector).toHaveTextContent(
      copy.node_self_hosted_models_reuse_vlm_recovery_v017_title,
    );
    expect(inspector).toHaveTextContent(
      copy.node_self_hosted_models_reuse_vlm_recovery_v017_summary,
    );
    expect(inspector).toHaveTextContent(
      copy.node_self_hosted_models_reuse_vlm_recovery_v017_after,
    );
    expect(getActiveSpineTickLabels()).toEqual(["v0.17.0"]);

    // Index the raw release-videos manifest independently of the production resolver under test.
    // Never hardcode whether v0.17.0 already has a release film; decouple exact v0.17.0 card
    // expectations from the shared v0.17.* Genesis spine badge so future v0.17.0/v0.17.1+ film
    // additions never drift.
    const manifestByExactVersion = new Map(
      rawReleaseVideosManifest.releases.map((entry) => [entry.version, entry]),
    );
    const exactV170 = manifestByExactVersion.get("v0.17.0") ?? null;
    const exactV160 = manifestByExactVersion.get("v0.16.0") ?? null;
    const latestV17SeriesFilm =
      [...rawReleaseVideosManifest.releases]
        .reverse()
        .find((entry) => /^v0\.17\.\d+$/u.test(entry.version)) ?? null;
    const expectedV170CardFilm = exactV170 ?? latestV17SeriesFilm;

    // 1) Inspector card expectation (exact v0.17.0 first, then v0.17.* series fallback)
    if (expectedV170CardFilm?.status === "ready") {
      const v170FilmCard = within(inspector).getByTestId(
        "evolution-inspector-release-film",
      );
      expect(v170FilmCard).toHaveAttribute(
        "data-version",
        expectedV170CardFilm.version,
      );
      expect(v170FilmCard).toHaveAttribute("data-availability", "ready");
    } else if (expectedV170CardFilm) {
      const v170FilmCard = within(inspector).getByTestId(
        "evolution-inspector-release-film",
      );
      expect(v170FilmCard).toHaveAttribute(
        "data-version",
        expectedV170CardFilm.version,
      );
      expect(v170FilmCard).toHaveAttribute("data-availability", "upcoming");
    } else {
      expect(
        within(inspector).queryByTestId("evolution-inspector-release-film"),
      ).not.toBeInTheDocument();
    }

    // 2) Shared v0.17 Genesis spine badge expectation (strictly tracks latest v0.17.* series entry)
    if (latestV17SeriesFilm?.status === "ready") {
      expect(
        screen.getByTestId(
          `evolution-spine-video-badge-${latestV17SeriesFilm.version}`,
        ),
      ).toBeInTheDocument();
    } else if (latestV17SeriesFilm) {
      expect(
        screen.queryByTestId(
          `evolution-spine-video-badge-${latestV17SeriesFilm.version}`,
        ),
      ).not.toBeInTheDocument();
    } else {
      expect(
        screen.queryByTestId("evolution-spine-video-badge-v0.17.0"),
      ).not.toBeInTheDocument();
    }

    // Selecting a v0.16.0 milestone via search matches the exact v0.16.0 manifest entry.
    fireEvent.change(screen.getByTestId("evolution-atlas-search"), {
      target: { value: copy.node_artifact_diff_offline_export_v016_title },
    });
    if (exactV160?.status === "ready") {
      const v160FilmCard = within(inspector).getByTestId(
        "evolution-inspector-release-film",
      );
      expect(v160FilmCard).toHaveAttribute("data-version", "v0.16.0");
      expect(v160FilmCard).toHaveAttribute("data-availability", "ready");
    } else if (exactV160) {
      const v160FilmCard = within(inspector).getByTestId(
        "evolution-inspector-release-film",
      );
      expect(v160FilmCard).toHaveAttribute("data-version", "v0.16.0");
      expect(v160FilmCard).toHaveAttribute("data-availability", "upcoming");
    } else {
      expect(
        within(inspector).queryByTestId("evolution-inspector-release-film"),
      ).not.toBeInTheDocument();
    }

    expect(
      screen.getByTestId("evolution-spine-video-badge-v0.15.0"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("evolution-spine-video-badge-v0.14.0"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.15.0"));
    const v15FilmCard = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v15FilmCard).toHaveAttribute("data-version", "v0.15.0");
    expect(v15FilmCard).toHaveAttribute("data-availability", "ready");
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.14.0"));
    const v14FilmCard = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v14FilmCard).toHaveAttribute("data-version", "v0.14.0");
    expect(v14FilmCard).toHaveAttribute("data-availability", "ready");
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.13.0"));
    const v13FilmCard = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v13FilmCard).toHaveAttribute("data-version", "v0.13.0");
    expect(v13FilmCard).toHaveAttribute("data-availability", "ready");
    fireEvent.change(screen.getByTestId("evolution-atlas-search"), {
      target: {
        value: copy.node_mobile_pulse_brief_vocab_wiki_v017_title,
      },
    });
    expect(getActiveSpineTickLabels()).toEqual(["v0.17.0"]);
    expect(inspector).toHaveTextContent(
      copy.node_mobile_pulse_brief_vocab_wiki_v017_after,
    );
  });

  it("decouples exact v0.17.0 card resolution from v0.17.* spine badge resolution across absent, ready, upcoming, and v0.17.1+ series combinations", () => {
    setSkipEvolutionStrataCanvasForTest(true);
    const realResolve = evolutionReleaseVideos.resolveAtlasReleaseVideo;
    const makeMockEntry = (
      version: string,
      status: "ready" | "upcoming",
    ): evolutionReleaseVideos.AtlasReleaseVideoEntry => ({
      version,
      baselineVersion: "v0.16.6",
      accentHex: "#005EC4",
      surfaceHex: "#0D0E10",
      durationSec: 40,
      videoKey: `${version}/lingerx-${version}-atlas.mp4`,
      posterKey: `${version}/poster.webp`,
      sha256: "0".repeat(64),
      sizeBytes: 1024,
      posterSha256: "1".repeat(64),
      posterSizeBytes: 512,
      status,
    });

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly exactV170: evolutionReleaseVideos.AtlasReleaseVideoEntry | null;
      readonly seriesLatestV17: evolutionReleaseVideos.AtlasReleaseVideoEntry | null;
      readonly expectedCardVersion: string | null;
      readonly expectedCardAvailability: "ready" | "upcoming" | null;
      readonly expectedSpineBadgeVersion: string | null;
      readonly absentSpineBadgeVersions: readonly string[];
    }> = [
      {
        name: "v0.17.0 absent (exact + series)",
        exactV170: null,
        seriesLatestV17: null,
        expectedCardVersion: null,
        expectedCardAvailability: null,
        expectedSpineBadgeVersion: null,
        absentSpineBadgeVersions: ["v0.17.0", "v0.17.1"],
      },
      {
        name: "v0.17.0 ready (exact + series)",
        exactV170: makeMockEntry("v0.17.0", "ready"),
        seriesLatestV17: makeMockEntry("v0.17.0", "ready"),
        expectedCardVersion: "v0.17.0",
        expectedCardAvailability: "ready",
        expectedSpineBadgeVersion: "v0.17.0",
        absentSpineBadgeVersions: ["v0.17.1"],
      },
      {
        name: "v0.17.0 upcoming (exact + series)",
        exactV170: makeMockEntry("v0.17.0", "upcoming"),
        seriesLatestV17: makeMockEntry("v0.17.0", "upcoming"),
        expectedCardVersion: "v0.17.0",
        expectedCardAvailability: "upcoming",
        expectedSpineBadgeVersion: null,
        absentSpineBadgeVersions: ["v0.17.0", "v0.17.1"],
      },
      {
        name: "v0.17.0 ready + later v0.17.1 ready on shared v0.17 spine",
        exactV170: makeMockEntry("v0.17.0", "ready"),
        seriesLatestV17: makeMockEntry("v0.17.1", "ready"),
        expectedCardVersion: "v0.17.0",
        expectedCardAvailability: "ready",
        expectedSpineBadgeVersion: "v0.17.1",
        absentSpineBadgeVersions: ["v0.17.0"],
      },
      {
        name: "v0.17.0 ready + later v0.17.1 upcoming on shared v0.17 spine",
        exactV170: makeMockEntry("v0.17.0", "ready"),
        seriesLatestV17: makeMockEntry("v0.17.1", "upcoming"),
        expectedCardVersion: "v0.17.0",
        expectedCardAvailability: "ready",
        expectedSpineBadgeVersion: null,
        absentSpineBadgeVersions: ["v0.17.0", "v0.17.1"],
      },
    ];

    for (const tc of cases) {
      const spy = vi
        .spyOn(evolutionReleaseVideos, "resolveAtlasReleaseVideo")
        .mockImplementation((versionOrPrefix) => {
          if (versionOrPrefix === "v0.17.0") return tc.exactV170;
          if (versionOrPrefix === "v0.17") return tc.seriesLatestV17;
          return realResolve(versionOrPrefix);
        });
      const view = renderAtlas();
      fireEvent.click(screen.getByTestId("evolution-inspector-toggle"));
      const inspector = screen.getByTestId("evolution-specimen-inspector");
      if (tc.expectedCardVersion && tc.expectedCardAvailability) {
        const card = within(inspector).getByTestId(
          "evolution-inspector-release-film",
        );
        expect(card, tc.name).toHaveAttribute(
          "data-version",
          tc.expectedCardVersion,
        );
        expect(card, tc.name).toHaveAttribute(
          "data-availability",
          tc.expectedCardAvailability,
        );
        if (tc.expectedCardAvailability === "ready") {
          expect(
            within(inspector).getByTestId("evolution-inspector-watch-film"),
            tc.name,
          ).toBeInTheDocument();
        } else {
          expect(
            within(inspector).queryByTestId("evolution-inspector-watch-film"),
            tc.name,
          ).not.toBeInTheDocument();
        }
      } else {
        expect(
          within(inspector).queryByTestId("evolution-inspector-release-film"),
          tc.name,
        ).not.toBeInTheDocument();
      }
      if (tc.expectedSpineBadgeVersion) {
        expect(
          screen.getByTestId(
            `evolution-spine-video-badge-${tc.expectedSpineBadgeVersion}`,
          ),
          tc.name,
        ).toBeInTheDocument();
      }
      for (const absentVersion of tc.absentSpineBadgeVersions) {
        expect(
          screen.queryByTestId(`evolution-spine-video-badge-${absentVersion}`),
          `${tc.name} (absent ${absentVersion})`,
        ).not.toBeInTheDocument();
      }
      view.unmount();
      spy.mockRestore();
    }
  });

  it("locates the exact v0.16.0 anchor from the release-film theater without regressing to v0.16.6, and keeps v0.15.0 and v0.14.0 locate targets intact", () => {
    renderAtlas();

    const manifestByExactVersion = new Map(
      rawReleaseVideosManifest.releases.map((entry) => [entry.version, entry]),
    );

    if (manifestByExactVersion.get("v0.16.0")?.status === "ready") {
      // Open via permanently sealed v0.15.0 spine badge and switch episodes in-theater so this
      // remains drift-proof once a future v0.16.x film replaces the shared v0.16 spine badge.
      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.15.0"),
      );
      fireEvent.click(screen.getByTestId("theater-episode-v0.16.0"));
      fireEvent.click(screen.getByTestId("theater-locate-in-atlas"));
      expect(
        screen.getByTestId("atlas-node-artifact-diff-offline-export-v016"),
      ).toHaveAttribute("data-selected", "true");
      expect(
        screen.getByTestId(
          "atlas-node-standalone-gateway-theme-airgap-sync-v0166",
        ),
      ).not.toHaveAttribute("data-selected", "true");
      expect(
        screen.getByTestId("atlas-node-standalone-gateway-live-language-v0165"),
      ).not.toHaveAttribute("data-selected", "true");
      expect(
        screen.getByTestId(
          "atlas-node-standalone-gateway-mode-readiness-v0164",
        ),
      ).not.toHaveAttribute("data-selected", "true");
      expect(
        screen.getByTestId("atlas-node-html-artifact-preview-workbench-v0161"),
      ).not.toHaveAttribute("data-selected", "true");
      expect(
        screen.getByTestId("evolution-specimen-inspector"),
      ).toHaveTextContent(
        "Artifact version diff, lossless restore, and local export",
      );
    }

    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.15.0"));
    fireEvent.click(screen.getByTestId("theater-locate-in-atlas"));
    expect(
      screen.getByTestId("atlas-node-agent-ops-canvas-v015"),
    ).toHaveAttribute("data-selected", "true");

    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.14.0"));
    fireEvent.click(screen.getByTestId("theater-locate-in-atlas"));
    expect(screen.getByTestId("atlas-node-model-storage-v014")).toHaveAttribute(
      "data-selected",
      "true",
    );
  });

  it("uniquely highlights the active minor spine tick for v0.10.x, v0.11.x, v0.12.x, v0.1.x, and v0.9.0 searches and tick clicks without falsely lighting v0.1.0 (#2009)", async () => {
    await setLanguage("zh-CN");
    renderAtlas();

    // Open inspector so filtered results auto-select the single matching milestone
    fireEvent.click(screen.getByTestId("evolution-inspector-toggle"));
    const search = screen.getByTestId("evolution-atlas-search");
    const nowLabel = zhCN.evolutionAtlas.genesisNowLabel;

    // 1) Control: search "1385" (v0.9.0) -> only v0.9.0 active, v0.1.0 inactive
    fireEvent.change(search, { target: { value: "1385" } });
    expect(
      screen.getByTestId("atlas-node-horizon-pluggable-im-channels"),
    ).toBeInTheDocument();
    expect(getActiveSpineTickLabels()).toEqual(["v0.9.0"]);
    expect(
      screen.getByTestId("evolution-spine-tick-v0.1.0"),
    ).not.toHaveAttribute("data-active");
    expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
      `v0.17.0 · ${nowLabel}`,
    );

    // 2) Repro 1: search "1392" (v0.10.0) -> ONLY v0.10.0 active, never v0.1.0
    fireEvent.change(search, { target: { value: "1392" } });
    expect(
      screen.getByTestId("atlas-node-horizon-crew-async-diagnosis"),
    ).toBeInTheDocument();
    expect(getActiveSpineTickLabels()).toEqual(["v0.10.0"]);
    expect(
      screen.getByTestId("evolution-spine-tick-v0.1.0"),
    ).not.toHaveAttribute("data-active");

    // Clicking v0.1.0 spine tick while filtered to v0.10.0 clears search and navigates to v0.1.0 (not stuck on v0.10.0)
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.1.0"));
    expect(search).toHaveValue("");
    expect(screen.getByTestId("atlas-node-lingerx-rebrand")).toHaveAttribute(
      "data-selected",
      "true",
    );
    expect(getActiveSpineTickLabels()).toEqual(["v0.1.0"]);
    expect(
      screen.getByTestId("evolution-spine-tick-v0.10.0"),
    ).not.toHaveAttribute("data-active");
    expect(
      screen.getByTestId("evolution-spine-tick-v0.11.0"),
    ).not.toHaveAttribute("data-active");
    expect(
      screen.getByTestId("evolution-spine-tick-v0.12.0"),
    ).not.toHaveAttribute("data-active");
    expect(
      screen.getByTestId("evolution-spine-tick-v0.13.0"),
    ).not.toHaveAttribute("data-active");

    // Clicking v0.11.0 spine tick while filtered to same-epoch v0.10.0 clears search and jumps to v0.11.0
    fireEvent.change(search, { target: { value: "1392" } });
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.11.0"));
    expect(search).toHaveValue("");
    expect(
      screen.getByTestId("atlas-node-ios-swift-android-local-v011"),
    ).toHaveAttribute("data-selected", "true");
    expect(getActiveSpineTickLabels()).toEqual(["v0.11.0"]);

    // 3) Repro 2: search group-threads zh-CN query (v0.11.0) -> ONLY v0.11.0 active, never v0.1.0, orange NOW preserved
    const groupThreadsQuery =
      zhCN.evolutionAtlas.node_group_threads_steer_calm_ux_title.slice(0, 6);
    fireEvent.change(search, { target: { value: groupThreadsQuery } });
    expect(
      screen.getByTestId("atlas-node-group-threads-steer-calm-ux"),
    ).toBeInTheDocument();
    expect(getActiveSpineTickLabels()).toEqual(["v0.11.0"]);
    expect(
      screen.getByTestId("evolution-spine-tick-v0.1.0"),
    ).not.toHaveAttribute("data-active");
    expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
      `v0.17.0 · ${nowLabel}`,
    );

    // 4) Clicking each spine tick sequentially keeps a unique selection
    for (const tickLabel of [
      "v0.1.0",
      "v0.9.0",
      "v0.10.0",
      "v0.11.0",
      "v0.12.0",
      "v0.13.0",
      "v0.14.0",
      "v0.15.0",
      "v0.16.6",
      "v0.17.0",
    ]) {
      fireEvent.click(screen.getByTestId(`evolution-spine-tick-${tickLabel}`));
      expect(getActiveSpineTickLabels()).toEqual([tickLabel]);
    }
    expect(
      screen.getByTestId("evolution-spine-tick-v0.1.0"),
    ).not.toHaveAttribute("data-active");
    expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
      `v0.17.0 · ${nowLabel}`,
    );
  });

  it("keeps the orange NOW marker independent and avoids highlighting v0.1.0 when running on v0.11.0 or rendering patch/future versions (#2009)", async () => {
    setSkipEvolutionStrataCanvasForTest(true);
    await setLanguage("zh-CN");
    const win = window as unknown as {
      lingerDesktop?: { version?: string };
    };
    const previousDesktop = win.lingerDesktop;
    win.lingerDesktop = { version: "0.11.0" };
    try {
      const first = renderAtlas();
      fireEvent.click(screen.getByTestId("evolution-inspector-toggle"));
      const groupThreadsQuery =
        zhCN.evolutionAtlas.node_group_threads_steer_calm_ux_title.slice(0, 6);
      fireEvent.change(screen.getByTestId("evolution-atlas-search"), {
        target: { value: groupThreadsQuery },
      });
      expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
        `v0.11.0 · ${zhCN.evolutionAtlas.genesisNowLabel}`,
      );
      expect(getActiveSpineTickLabels()).toEqual(["v0.11.0"]);
      expect(
        screen.getByTestId("evolution-spine-tick-v0.1.0"),
      ).not.toHaveAttribute("data-active");
      first.unmount();
    } finally {
      win.lingerDesktop = previousDesktop;
    }

    // Direct Genesis strip checks for patch versions and future multi-digit/major versions
    const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["v0.1.0", ["v0.1.0"]],
      ["v0.1.1", ["v0.1.0"]],
      ["v0.1.9", ["v0.1.0"]],
      ["v0.10.4", ["v0.10.0"]],
      ["v0.11.2", ["v0.11.0"]],
      ["v0.12.0", ["v0.12.0"]],
      ["v0.13.0", ["v0.13.0"]],
      ["v0.14.1", ["v0.14.0"]],
      ["v0.15.0", ["v0.15.0"]],
      ["v0.15.1", ["v0.15.0"]],
      ["v0.16.0", ["v0.16.6"]],
      ["v0.16.1", ["v0.16.6"]],
      ["v0.16.2", ["v0.16.6"]],
      ["v0.16.3", ["v0.16.6"]],
      ["v0.16.4", ["v0.16.6"]],
      ["v0.16.5", ["v0.16.6"]],
      ["v0.16.6", ["v0.16.6"]],
      ["v0.17.0", ["v0.17.0"]],
      ["v0.17.1", ["v0.17.0"]],
      ["v0.100.0", []],
      ["v1.10.0", []],
    ];
    for (const [activeNodeVersion, expectedActive] of cases) {
      const rendered = render(
        <EvolutionGenesisStrip
          activeNodeVersion={activeNodeVersion}
          awakenedCount={10}
          currentVersionTag="v0.13.0"
          onJumpEpoch={vi.fn()}
          showHorizon={false}
          totalLandedCount={72}
        />,
      );
      expect(
        getActiveSpineTickLabels(),
        `activeNodeVersion=${activeNodeVersion}`,
      ).toEqual(expectedActive);
      rendered.unmount();
    }
  });
});
