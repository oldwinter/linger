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
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import milestonesZh from "@/i18n/locales/lingerx/atlas-milestones.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import { EvolutionAtlasPage } from "./evolution-atlas-page";
import { EvolutionGenesisStrip } from "./evolution-genesis-strip";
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

  it("renders v0.14.0 Genesis telemetry with interactive v0.6.0–v0.14.0 ticks and starts with desktop inspector collapsed", () => {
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
      "v0.14.0 · NOW",
    );

    // Intermediate minor releases are never skipped and are keyboard-reachable buttons
    for (const label of [
      "PR #4",
      "v0.6.0",
      "v0.7.0",
      "v0.8.0",
      "v0.9.0",
      "v0.10.0",
      "v0.11.0",
      "v0.12.0",
      "v0.13.0",
      "v0.14.0",
    ]) {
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

  it("scrolls the desktop epoch section (not hidden mobile DOM) when clicking I–IV and spine ticks including v0.9.0–v0.14.0", () => {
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
      version: "0.13.0",
      update: {
        getInfo: vi.fn(async () => ({ appVersion: "0.15.0" })),
      },
    };
    try {
      renderAtlas();
      expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
        "v0.13.0 · NOW",
      );
      await vi.waitFor(() => {
        expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
          "v0.15.0 · NOW",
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
      // Unmapped future ticks fall back to the last Era IV milestone.
      fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.15.0"));
      expect(
        screen.getByTestId("atlas-node-mobile-outbox-v014"),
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

    // Recent delta card accessible name does not duplicate version (e.g. "v0.13.0 v0.13.0")
    const v13Card = screen.getByTestId(
      "atlas-node-multimodal-hub-hardware-fit-v013",
    );
    expect(v13Card.textContent).not.toMatch(/v0\.13\.0\s+v0\.13\.0/u);
    expect(
      screen.getByTestId("atlas-delta-dot-multimodal-hub-hardware-fit-v013"),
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

    // Recent pulse keeps the two latest minor releases.
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("evolution-filter-delta"));
    expect(
      screen.getByTestId("atlas-node-multimodal-hub-hardware-fit-v013"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("atlas-node-model-storage-v014"),
    ).toBeInTheDocument();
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

  it("opens the localized v0.14.0 milestone with its own v0.14.0 release film instead of borrowing from an earlier release", async () => {
    await setLanguage("zh-CN");
    window.localStorage.setItem(
      EVOLUTION_ATLAS_SEEN_VERSION_KEY,
      "0.13.0.20261222",
    );
    expect(hasUnseenEvolutionPulse()).toBe(true);
    renderAtlas();
    expect(hasUnseenEvolutionPulse()).toBe(false);
    fireEvent.click(screen.getByTestId("evolution-inspector-toggle"));
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    const copy = milestonesZh.atlasMilestones;
    expect(inspector).toHaveTextContent(copy.node_model_storage_v014_title);
    expect(inspector).toHaveTextContent(copy.node_model_storage_v014_summary);
    expect(inspector).toHaveTextContent(copy.node_model_storage_v014_after);
    expect(getActiveSpineTickLabels()).toEqual(["v0.14.0"]);
    const v14FilmCard = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v14FilmCard).toHaveAttribute("data-version", "v0.14.0");
    expect(v14FilmCard).toHaveAttribute("data-availability", "ready");
    expect(
      screen.getByTestId("evolution-spine-video-badge-v0.14.0"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.13.0"));
    expect(
      within(inspector).getByTestId("evolution-inspector-release-film"),
    ).toHaveAttribute("data-version", "v0.13.0");
    fireEvent.change(screen.getByTestId("evolution-atlas-search"), {
      target: { value: copy.node_mobile_outbox_v014_title },
    });
    expect(getActiveSpineTickLabels()).toEqual(["v0.14.0"]);
    expect(inspector).toHaveTextContent(copy.node_mobile_outbox_v014_after);
  });

  it("localizes Horizon spans and desktop shortcut hints in zh-CN, uses scrollable Genesis SVG, and clears pinned localStorage on Escape while respecting IME keyCode 229 (#1609)", async () => {
    await setLanguage("zh-CN");
    renderAtlas();

    // 1) zh-CN renders localized page chrome and shipped v0.12.0 / v0.13.0 milestones without hardcoded English Horizon labels
    const pageText =
      screen.getByTestId("evolution-atlas-page").textContent ?? "";
    expect(pageText).not.toContain("Open PRs");
    expect(pageText).not.toContain("Upcoming");
    expect(pageText).toContain(
      zhCN.evolutionAtlas.node_local_models_voice_gateway_v012_title,
    );
    expect(pageText).toContain(
      zhCN.evolutionAtlas.node_multimodal_hub_hardware_fit_v013_title,
    );

    // 2) Genesis SVG sits in an overflow-x-auto wrapper with readable min-width
    const scrollWrap = screen.getByTestId("evolution-genesis-svg-scroll");
    expect(scrollWrap.className).toContain("overflow-x-auto");
    const svg = scrollWrap.querySelector("svg");
    expect(svg?.getAttribute("class")).toContain("min-w-[780px]");

    // 3) Desktop shortcut hints are localized in zh-CN inspector
    fireEvent.click(screen.getByTestId("atlas-node-point-chat-screen-pointer"));
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    const desktopNote = within(inspector).getByTestId(
      "evolution-desktop-only-note",
    );
    expect(desktopNote.textContent).not.toContain("Global Hotkey");
    expect(desktopNote.textContent).toContain(
      zhCN.evolutionAtlas.shortcutHintPointChat,
    );

    // Non-causal dimmed card uses higher opacity-55 contrast (not opacity-35)
    const nonCausalCard = screen.getByTestId("atlas-node-magpie-cockpit");
    expect(nonCausalCard.className).toContain("opacity-55");
    expect(nonCausalCard.className).not.toContain("opacity-35");

    // 4) Pinning then pressing Escape with IME keyCode 229 keeps inspector open;
    // real Escape closes AND clears pinned localStorage consistently.
    fireEvent.click(within(inspector).getByTestId("evolution-inspector-pin"));
    expect(
      window.localStorage.getItem(EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY),
    ).toBe("pinned");

    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    expect(
      screen.getByTestId("evolution-specimen-inspector"),
    ).toBeInTheDocument();
    expect(
      window.localStorage.getItem(EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY),
    ).toBe("pinned");

    fireEvent.keyDown(window, { key: "Escape", keyCode: 27 });
    expect(
      screen.queryByTestId("evolution-specimen-inspector"),
    ).not.toBeInTheDocument();
    expect(
      window.localStorage.getItem(EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY),
    ).toBe("collapsed");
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
      `v0.14.0 · ${nowLabel}`,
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
      `v0.14.0 · ${nowLabel}`,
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
    ]) {
      fireEvent.click(screen.getByTestId(`evolution-spine-tick-${tickLabel}`));
      expect(getActiveSpineTickLabels()).toEqual([tickLabel]);
    }
    expect(
      screen.getByTestId("evolution-spine-tick-v0.1.0"),
    ).not.toHaveAttribute("data-active");
    expect(screen.getByTestId("evolution-now-marker")).toHaveTextContent(
      `v0.14.0 · ${nowLabel}`,
    );
  });

  it("keeps the orange NOW marker independent and avoids highlighting v0.1.0 when running on v0.11.0 or rendering patch/future versions (#2009)", async () => {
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
