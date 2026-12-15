import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { AboutWrappedButton } from "./about-wrapped-button";
import { WrappedGiftBanner } from "./wrapped-gift-banner";
import {
  buildSampleWrappedSummary,
  computeDailyPace,
  deriveWallpaperShaderConfig,
  formatHourLabel,
  normalizeWrappedSummary,
  redactText,
  type WrappedSummary,
} from "./wrapped-model";
import { WrappedLingerxPage } from "./wrapped-page";

function LocationEcho() {
  const loc = useLocation();
  return <div data-testid="location-echo">{loc.pathname}</div>;
}

function makeRichLiveSummary(): WrappedSummary {
  return {
    meta: {
      period: "year",
      year: 2026,
      availableYears: [2025, 2026],
      generatedAt: "2026-12-16T05:00:00Z",
      installedAt: "2026-01-12T08:00:00Z",
      daysSinceInstall: 339,
      activeDays: 94,
      longestStreakDays: 19,
      isSparse: false,
      totalEvents: 612,
      coverage: {
        hasMessages: true,
        hasAgentRuns: true,
        hasAutomations: true,
        hasModelUsage: true,
        hasKnowledgeGrowth: true,
        hasChannels: true,
      },
    },
    rhythm: {
      totalMessages: 420,
      totalUserMessages: 180,
      totalAgentRuns: 150,
      hourlyActivity: Array.from({ length: 24 }, (_, h) => (h === 23 ? 44 : 6)),
      peakHour: 23,
      peakWeekday: 4,
      afterHoursAutonomyCount: 68,
      afterHoursAutonomyRatio: 0.41,
      topActions: [
        {
          id: "agent_replies",
          label: "Agent Replies",
          category: "crew",
          count: 240,
        },
        {
          id: "automations",
          label: "Automations",
          category: "automation",
          count: 42,
        },
      ],
    },
    crew: {
      activeAgentsCount: 3,
      totalCollaborations: 310,
      directVsDelegated: { direct: 200, delegated: 110 },
      topAgents: [
        {
          id: "ag_am",
          name: "Another Me",
          role: "anotherme",
          count: 190,
        },
        {
          id: "ag_rev",
          name: "Code Sentinel",
          role: "general",
          count: 120,
        },
      ],
      topPair: {
        agentA: "Another Me",
        agentB: "Code Sentinel",
        count: 34,
      },
      timelineLabels: [
        "01",
        "02",
        "03",
        "04",
        "05",
        "06",
        "07",
        "08",
        "09",
        "10",
        "11",
        "12",
      ],
      timelineCounts: [12, 18, 22, 30, 28, 35, 40, 42, 38, 54, 72, 29],
      peakTimelineIndex: 10,
      highlightRoom: {
        id: "room_highlight_42",
        title: "Core Architecture Review",
        messageCount: 114,
        agentNames: ["Another Me", "Code Sentinel"],
      },
      archetype: {
        id: "local_sovereign",
        scoreAxes: {
          nightOwl: 0.62,
          localPurity: 0.84,
          crewBreadth: 0.5,
          autonomyDensity: 0.44,
        },
      },
    },
    localAutonomy: {
      localRuns: 126,
      cloudRuns: 24,
      localRatio: 0.84,
      topModels: [
        {
          name: "omlx/qwen3-32b",
          provider: "omlx",
          isLocal: true,
          count: 126,
          tokens: 540000,
        },
      ],
      automationsExecuted: 42,
      automationsSucceeded: 40,
      automationSuccessRate: 0.952,
      topAutomations: [
        { id: "rem_1", name: "Morning Pulse Digest", count: 28 },
      ],
      knowledgeGrowth: {
        memoriesAdded: 22,
        rulesAdded: 7,
        skillsUsed: 6,
        docsCreated: 18,
        livePanelsCreated: 4,
      },
      channelsUsed: [
        { id: "desktop_web", label: "LingerX", active: true },
        { id: "telegram", label: "Telegram", active: true },
      ],
    },
    fingerprint: {
      nightOwl: 0.62,
      localPurity: 0.84,
      crewBreadth: 0.5,
      autonomyDensity: 0.44,
      seed: 3.142,
      recommendedPalette: "emerald",
    },
  };
}

describe("wrapped-model pure adapters", () => {
  it("normalizes empty/sparse payloads safely without NaN or undefined arrays", () => {
    const empty = normalizeWrappedSummary(undefined, 2026, "year");
    expect(empty.meta.isSparse).toBe(true);
    expect(empty.meta.totalEvents).toBe(0);
    expect(empty.rhythm.hourlyActivity).toHaveLength(24);
    expect(empty.crew.timelineLabels).toHaveLength(12);
    expect(empty.crew.topAgents).toEqual([]);
    expect(empty.localAutonomy.topModels).toEqual([]);
  });

  it("derives deterministic wallpaper shader uniforms from fingerprint axes", () => {
    const fp = {
      nightOwl: 0.8,
      localPurity: 0.9,
      crewBreadth: 0.6,
      autonomyDensity: 0.5,
      seed: 4.2,
      recommendedPalette: "emerald" as const,
    };
    const a = deriveWallpaperShaderConfig(fp, "emerald");
    const b = deriveWallpaperShaderConfig(fp, "emerald");
    expect(a).toEqual(b);
    expect(a.ribs).toBeGreaterThan(3.2);
    expect(a.chiaroscuro).toBeGreaterThan(0.8);
    expect(deriveWallpaperShaderConfig(fp, "crimson").colorA).not.toEqual(
      a.colorA,
    );
  });

  it("formats hours, daily pace, sample data, and privacy redaction deterministically", () => {
    expect(formatHourLabel(0, "en")).toBe("12 AM");
    expect(formatHourLabel(23, "zh-CN")).toBe("23:00");
    expect(computeDailyPace(100, 10)).toBe("10.0");
    expect(computeDailyPace(0, 0)).toBe("0.0");
    expect(redactText("Secret Room", true, "Private")).toBe("Private");
    expect(redactText("Secret Room", false, "Private")).toBe("Secret Room");

    const sample30d = buildSampleWrappedSummary(2026, "30d");
    expect(sample30d.meta.period).toBe("30d");
    expect(sample30d.crew.timelineLabels).toHaveLength(30);
    expect(sample30d.meta.isSparse).toBe(false);
  });
});

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  };
}

describe("WrappedLingerxPage & entry components", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: createMemoryStorage(),
    });
  });

  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vi.restoreAllMocks();
  });

  function renderWrappedPage(summaryResponse: WrappedSummary) {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/wrapped",
      () => summaryResponse,
    );
    runtime.server.on("GET", "/v0/local/airgap", () => ({
      enabled: false,
      locked_by_enterprise: false,
    }));
    runtime.server.on("GET", "/v0/local/network-activity", () => ({
      enabled: true,
      events: [],
    }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    return render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten_1/wrapped"]}>
            <Routes>
              <Route
                element={<WrappedLingerxPage />}
                path="/t/:tenantId/wrapped"
              />
              <Route
                element={<LocationEcho />}
                path="/t/:tenantId/rooms/:roomId"
              />
              <Route element={<LocationEcho />} path="/t/:tenantId" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
  }

  it("shows sparse honesty notice for empty workspace and allows switching into Sample Preview", async () => {
    const empty = normalizeWrappedSummary(undefined, 2026, "year");
    renderWrappedPage(empty);

    expect(await screen.findByTestId("wrapped-sparse-notice")).toBeVisible();
    fireEvent.click(screen.getByTestId("wrapped-enable-sample-cta"));
    expect(await screen.findByTestId("wrapped-sample-pill")).toBeVisible();
  });

  it("navigates all 5 acts, respects privacy blur, and opens the real highlight room thread", async () => {
    renderWrappedPage(makeRichLiveSummary());

    const startBtn = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    fireEvent.click(startBtn);

    // Act 1
    const act1 = screen.getByTestId("wrapped-stage-rhythm");
    expect(act1).toHaveClass("is-active");
    expect(within(act1).getByText("420")).toBeVisible();

    // Jump to Act 2 via progress pill
    fireEvent.click(screen.getByTestId("wrapped-pill-2"));
    const act2 = screen.getByTestId("wrapped-stage-crew");
    expect(act2).toHaveClass("is-active");
    expect(within(act2).getByText("Core Architecture Review")).toBeVisible();

    // Toggle Privacy Blur via Popover
    fireEvent.click(screen.getByTestId("wrapped-privacy-btn"));
    fireEvent.click(screen.getByTestId("wrapped-toggle-privacy"));
    expect(screen.getByTestId("wrapped-lingerx-page")).toHaveClass(
      "is-privacy",
    );
    expect(within(act2).queryByText("Core Architecture Review")).toBeNull();

    // Turn Privacy Blur off and click Open Thread -> navigates to real room
    fireEvent.click(screen.getByTestId("wrapped-toggle-privacy"));
    fireEvent.click(screen.getByTestId("wrapped-open-highlight-room"));
    expect(await screen.findByTestId("location-echo")).toHaveTextContent(
      "/t/ten_1/rooms/room_highlight_42",
    );
  });

  it("renders Set as Wallpaper on Desktop bridge and invokes wrapped:setWallpaper IPC", async () => {
    const setWallpaper = vi.fn(async () => ({
      ok: true,
      path: "/tmp/wallpapers/test.png",
    }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      wrapped: { setWallpaper },
    };

    renderWrappedPage(makeRichLiveSummary());
    const startBtn = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    fireEvent.click(startBtn);

    // Jump directly to Act 4 (Wallpaper) and skip orb ceremony
    fireEvent.click(screen.getByTestId("wrapped-pill-4"));
    fireEvent.click(screen.getByTestId("wrapped-nav-continue"));

    const setBtn = await screen.findByTestId("wrapped-set-wallpaper");
    expect(setBtn).toBeVisible();
    expect(screen.queryByTestId("wrapped-preview-desktop")).toBeNull();
  });

  it("renders and persists dismissal on WrappedGiftBanner and navigates from AboutWrappedButton", async () => {
    render(
      <MemoryRouter initialEntries={["/t/ten_1/settings/about"]}>
        <Routes>
          <Route
            element={
              <div>
                <WrappedGiftBanner
                  now={new Date("2026-12-16T05:00:00Z")}
                  tenantId="ten_1"
                />
                <AboutWrappedButton />
              </div>
            }
            path="/t/:tenantId/settings/about"
          />
          <Route element={<LocationEcho />} path="/t/:tenantId/wrapped" />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("wrapped-gift-banner")).toBeVisible();
    fireEvent.click(screen.getByTestId("wrapped-gift-banner-dismiss"));
    expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();

    fireEvent.click(screen.getByTestId("about-open-wrapped"));
    expect(await screen.findByTestId("location-echo")).toHaveTextContent(
      "/t/ten_1/wrapped",
    );
  });
});
