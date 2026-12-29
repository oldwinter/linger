import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Suspense, useState } from "react";
import {
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  createMemoryRouter,
  useLocation,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { anotherMeQueryKey } from "@/features/rooms/bootstrap-queries";
import { RoomShell } from "@/features/rooms/room-shell";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { AboutWrappedButton } from "./about-wrapped-button";
import { WrappedBanner } from "./wrapped-banner-slot";
import * as exporter from "./wrapped-exporter";
import { WrappedGiftBanner } from "./wrapped-gift-banner";
import {
  buildSampleWrappedSummary,
  computeDailyPace,
  deriveWallpaperShaderConfig,
  formatHourLabel,
  formatInstalledDisplayText,
  formatLocalPurityDisplay,
  formatPeakHourDisplay,
  formatPeakWeekdayDisplay,
  formatPeriodPillText,
  normalizeWrappedSummary,
  redactText,
  type WrappedSummary,
} from "./wrapped-model";
import { DesktopPreviewModal } from "./wrapped-stages-finale";
import { WrappedLingerxPage } from "./wrapped-page";

function LocationEcho() {
  const loc = useLocation();
  return <div data-testid="location-echo">{loc.pathname}</div>;
}

function makeRichLiveSummary(
  overrides?: Partial<WrappedSummary>,
): WrappedSummary {
  const base: WrappedSummary = {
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
        docsCreated: 18,
        livePanelsCreated: 4,
      },
      enabledSkillsCount: 6,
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
  return { ...base, ...overrides };
}

function createMockCanvas2DContext(drawnTexts: string[]) {
  const gradient = { addColorStop: vi.fn() };
  return {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    drawImage: vi.fn(),
    createLinearGradient: vi.fn(() => gradient),
    createRadialGradient: vi.fn(() => gradient),
    measureText: vi.fn((text: string) => ({ width: text.length * 14 })),
    fillText: vi.fn((text: string) => {
      drawnTexts.push(String(text));
    }),
  } as unknown as CanvasRenderingContext2D;
}

describe("wrapped-model pure adapters & shared formatters", () => {
  it("normalizes empty/sparse payloads safely without NaN, preserving nullable automationSuccessRate and separate enabledSkillsCount", () => {
    const empty = normalizeWrappedSummary(undefined, 2026, "year");
    expect(empty.meta.isSparse).toBe(true);
    expect(empty.meta.totalEvents).toBe(0);
    expect(empty.rhythm.hourlyActivity).toHaveLength(24);
    expect(empty.crew.timelineLabels).toHaveLength(12);
    expect(empty.crew.topAgents).toEqual([]);
    expect(empty.localAutonomy.topModels).toEqual([]);
    expect(empty.localAutonomy.automationSuccessRate).toBeNull();
    expect(empty.localAutonomy.enabledSkillsCount).toBe(0);
  });

  it("shares display formatting between UI and exporter: never substitutes activeDays for missing installedAt and preserves run-only peaks", () => {
    const runOnly = makeRichLiveSummary({
      meta: {
        ...makeRichLiveSummary().meta,
        installedAt: undefined,
        activeDays: 17,
        coverage: {
          hasMessages: false,
          hasAgentRuns: true,
          hasAutomations: false,
          hasModelUsage: true,
          hasKnowledgeGrowth: false,
          hasChannels: false,
        },
      },
      rhythm: {
        ...makeRichLiveSummary().rhythm,
        totalMessages: 0,
        peakHour: 22,
        peakWeekday: 2,
        hourlyActivity: Array.from({ length: 24 }, (_, h) =>
          h === 22 ? 9 : 0,
        ),
      },
    });

    expect(
      formatInstalledDisplayText(runOnly, "en", false, "Active Space"),
    ).toBe("Active Space");
    expect(
      formatInstalledDisplayText(runOnly, "en", true, "Active Space"),
    ).toBe("•••• ••");
    expect(formatPeakHourDisplay(runOnly, "en", false)).toBe("10 PM");
    expect(formatPeakHourDisplay(runOnly, "en", true)).toBe("••");
    expect(formatPeakWeekdayDisplay(runOnly, "Tuesday", false)).toBe("Tuesday");
    expect(formatPeakWeekdayDisplay(runOnly, "Tuesday", true)).toBe("•••");
    expect(formatLocalPurityDisplay(runOnly, false)).toBe("84%");
    expect(formatLocalPurityDisplay(runOnly, true)).toBe("••%");
    expect(formatPeriodPillText("30d", 2026, "30 DAYS")).toBe("30 DAYS");
    expect(formatPeriodPillText("year", 2026, "30 DAYS")).toBe("2026");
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

describe("Summary PNG exporter watermark, privacy masking & error propagation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("draws SAMPLE PREVIEW watermark, masks all sensitive values under Privacy Blur, and throws cleanly when 2D context fails", async () => {
    const drawnTexts: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      createMockCanvas2DContext(drawnTexts),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
      cb(null),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    );

    const summary = makeRichLiveSummary();
    const outcome = await exporter.exportSummarySnapshot({
      summary,
      privacy: true,
      isSamplePreview: true,
      shaderCanvas: null,
      labels: {
        wrappedWord: "Wrapped",
        periodPill30d: "30 DAYS",
        samplePreviewWatermark: "SAMPLE PREVIEW",
        installedEyebrow: "WORKSPACE SINCE",
        installedUnknown: "Active Space",
        messagesLabel: "Messages exchanged",
        automationsLabel: "Automations",
        collaborationsLabel: "Agent collaborations",
        peakHourLabel: "Most active hour",
        peakDayLabel: "Most productive day",
        topAgentEyebrow: "Top agent",
        topRoomShort: "Top thread",
        activeDaysLabel: "Active days",
        localPurityLabel: "Local-first",
        streakLabel: "Best streak",
        streakUnit: "days",
        dailyPaceLabel: "Events / active day",
        nightWatchLabel: "Night watch",
        archetypeEyebrow: "WORKFLOW ARCHETYPE",
        archetypeTitle: "Local Sovereign",
        archetypeDesc: "Private hardware",
        peakWeekdayText: "Thursday",
        redactedAgent: "Agent",
        redactedRoom: "Private thread",
        redactedDate: "•••• ••",
        locale: "en",
      },
    });

    expect(outcome).toBe("downloaded");
    expect(drawnTexts).toContain("SAMPLE PREVIEW");
    expect(drawnTexts).toContain("•••• ••");
    expect(drawnTexts).toContain("Agent");
    expect(drawnTexts).toContain("Top thread: Private thread");
    expect(drawnTexts).not.toContain("Another Me");
    expect(drawnTexts).not.toContain("Core Architecture Review");
    expect(drawnTexts).not.toContain("420");
    expect(drawnTexts).not.toContain("11 PM");
    expect(drawnTexts).not.toContain("Thursday");
    expect(drawnTexts).not.toContain("84%");
    expect(drawnTexts).toContain("Best streak");
    expect(drawnTexts).toContain("••• days");
    expect(drawnTexts).not.toContain("19 days");

    // R2-P2-3: Unmasked Summary PNG renders Best streak (longestStreakDays) cleanly.
    const unmaskedTexts: string[] = [];
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      createMockCanvas2DContext(unmaskedTexts),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
      cb(null),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    );
    await exporter.exportSummarySnapshot({
      summary,
      privacy: false,
      isSamplePreview: false,
      shaderCanvas: null,
      labels: {
        wrappedWord: "Wrapped",
        periodPill30d: "30 DAYS",
        samplePreviewWatermark: "SAMPLE PREVIEW",
        installedEyebrow: "WORKSPACE SINCE",
        installedUnknown: "Active Space",
        messagesLabel: "Messages",
        automationsLabel: "Automations",
        collaborationsLabel: "Collabs",
        peakHourLabel: "Peak hour",
        peakDayLabel: "Peak day",
        topAgentEyebrow: "Top agent",
        topRoomShort: "Top thread",
        activeDaysLabel: "Active days",
        localPurityLabel: "Local-first",
        streakLabel: "Best streak",
        streakUnit: "days",
        dailyPaceLabel: "Pace",
        nightWatchLabel: "Night",
        archetypeEyebrow: "Archetype",
        archetypeTitle: "Local Sovereign",
        archetypeDesc: "Private",
        peakWeekdayText: "Thursday",
        redactedAgent: "Agent",
        redactedRoom: "Private thread",
        redactedDate: "•••• ••",
        locale: "en",
      },
    });
    expect(unmaskedTexts).toContain("Best streak");
    expect(unmaskedTexts).toContain("19 days");

    // When 2D context is unavailable, export MUST reject instead of silently claiming success.
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

    await expect(
      exporter.exportSummarySnapshot({
        summary,
        privacy: false,
        isSamplePreview: false,
        shaderCanvas: null,
        labels: {
          wrappedWord: "Wrapped",
          periodPill30d: "30 DAYS",
          samplePreviewWatermark: "SAMPLE PREVIEW",
          installedEyebrow: "WORKSPACE SINCE",
          installedUnknown: "Active Space",
          messagesLabel: "Messages",
          automationsLabel: "Automations",
          collaborationsLabel: "Collabs",
          peakHourLabel: "Peak hour",
          peakDayLabel: "Peak day",
          topAgentEyebrow: "Top agent",
          topRoomShort: "Top thread",
          activeDaysLabel: "Active days",
          localPurityLabel: "Local-first",
          streakLabel: "Best streak",
          streakUnit: "days",
          dailyPaceLabel: "Pace",
          nightWatchLabel: "Night",
          archetypeEyebrow: "Archetype",
          archetypeTitle: "Local Sovereign",
          archetypeDesc: "Private",
          peakWeekdayText: "Thursday",
          redactedAgent: "Agent",
          redactedRoom: "Private thread",
          redactedDate: "•••• ••",
          locale: "en",
        },
      }),
    ).rejects.toThrow(/Canvas 2D context unavailable/i);
  });

  it("localizes default names and formats large night-watch counts in exported cards", async () => {
    await setLanguage("zh-CN");
    const drawnTexts: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      createMockCanvas2DContext(drawnTexts),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
      cb(null),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    );
    const summary = makeRichLiveSummary();
    summary.crew.topAgents[0]!.name = "New Agent";
    summary.crew.highlightRoom!.title = "New Agent";
    summary.rhythm.afterHoursAutonomyCount = 5707;
    const zhText = zhCN.wrappedLingerx;

    try {
      await exporter.exportSummarySnapshot({
        summary,
        privacy: false,
        shaderCanvas: null,
        labels: {
          wrappedWord: zhText.act5MedallionWrapped,
          periodPill30d: zhText.act5PeriodPill30d,
          samplePreviewWatermark: zhText.samplePill,
          installedEyebrow: zhText.act1InstalledEyebrow,
          installedUnknown: zhText.act1InstalledUnknown,
          messagesLabel: zhText.act1MessagesAwakened,
          automationsLabel: zhText.act5AutomationsShort,
          collaborationsLabel: zhText.act2CollaborationsLabel,
          peakHourLabel: zhText.act1PeakHourLabel,
          peakDayLabel: zhText.act1PeakWeekdayLabel,
          topAgentEyebrow: zhText.act5TopAgentShort,
          topRoomShort: zhText.act5TopRoomShort,
          activeDaysLabel: zhText.act5ActiveDaysShort,
          localPurityLabel: zhText.act5LocalPurityShort,
          streakLabel: zhText.act5StreakShort,
          streakUnit: zhText.act2StreakUnit,
          dailyPaceLabel: zhText.act5DailyPaceShort,
          nightWatchLabel: zhText.act5AfterHoursShort,
          archetypeEyebrow: zhText.act2ArchetypeEyebrow,
          archetypeTitle: zhText.archetypeLocalSovereignTitle,
          archetypeDesc: zhText.archetypeLocalSovereignDesc,
          peakWeekdayText: zhText.weekdayThu,
          redactedAgent: "Agent",
          redactedRoom: zhText.redactedRoom,
          redactedDate: "•••• ••",
          locale: "zh-CN",
        },
      });
    } finally {
      await setLanguage("en");
    }
    expect(drawnTexts).toContain("5,707");
    expect(
      drawnTexts.filter((text) => text === zhCN.starterAgent.newAgentName),
    ).toHaveLength(1);
    expect(drawnTexts).toContain(
      `${zhText.act5TopRoomShort}: ${zhCN.starterAgent.newAgentName}`,
    );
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
    defineGlobalProperty(window, "localStorage", {
      value: createMemoryStorage(),
    });
  });

  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vi.restoreAllMocks();
  });

  function renderWrappedPage(options: {
    summaryResponse?: WrappedSummary;
    wrappedHandler?: (ctx: {
      request: Request;
      url: URL;
    }) => WrappedSummary | Response | Promise<WrappedSummary | Response>;
    airgapResponse?:
      | Record<string, unknown>
      | (() =>
          | Record<string, unknown>
          | Response
          | Promise<Record<string, unknown> | Response>);
    networkActivityResponse?:
      | Record<string, unknown>
      | (() =>
          | Record<string, unknown>
          | Response
          | Promise<Record<string, unknown> | Response>);
  }) {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/wrapped", (ctx) => {
      if (options.wrappedHandler) {
        return options.wrappedHandler({
          request: ctx.request,
          url: new URL(ctx.request.url),
        });
      }
      return options.summaryResponse ?? makeRichLiveSummary();
    });
    runtime.server.on("GET", "/v0/local/airgap", () => {
      if (typeof options.airgapResponse === "function") {
        return options.airgapResponse();
      }
      return (
        options.airgapResponse ?? {
          enabled: false,
          locked_by_enterprise: false,
        }
      );
    });
    runtime.server.on("GET", "/v0/local/network-activity", () => {
      if (typeof options.networkActivityResponse === "function") {
        return options.networkActivityResponse();
      }
      return (
        options.networkActivityResponse ?? {
          enabled: true,
          events: [],
        }
      );
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const rendered = render(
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
              <Route element={<LocationEcho />} path="/t/:tenantId/rooms" />
              <Route element={<LocationEcho />} path="/t/:tenantId" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    return { ...rendered, runtime, queryClient };
  }

  it("shows sparse honesty notice for empty workspace and places Sample Preview in dedicated non-overlapping strip", async () => {
    const empty = normalizeWrappedSummary(undefined, 2026, "year");
    renderWrappedPage({ summaryResponse: empty });

    expect(await screen.findByTestId("wrapped-sparse-notice")).toBeVisible();
    fireEvent.click(screen.getByTestId("wrapped-enable-sample-cta"));
    const strip = await screen.findByTestId("wrapped-sample-strip");
    expect(strip).toBeVisible();
    expect(within(strip).getByTestId("wrapped-sample-pill")).toBeVisible();
  });

  it("keeps the zh-CN style and period options on one line in the privacy popover", async () => {
    await setLanguage("zh-CN");
    const style = document.createElement("style");
    style.textContent = readFileSync(
      resolve(import.meta.dirname, "../../app/wrapped-lingerx.css"),
      "utf8",
    );
    document.head.append(style);
    renderWrappedPage({ summaryResponse: makeRichLiveSummary() });
    fireEvent.click(await screen.findByTestId("wrapped-privacy-btn"));

    const popover = screen.getByTestId("wrapped-privacy-popover");
    const options = within(popover).getAllByRole("button");
    expect(options).toHaveLength(4);
    for (const option of options) {
      expect(option).toHaveStyle({ whiteSpace: "nowrap" });
      expect(option.parentElement).toHaveStyle({ flexShrink: "0" });
    }
  });

  it("keeps the intro title as one accessible label and exposes period state", async () => {
    await setLanguage("en");
    renderWrappedPage({ summaryResponse: makeRichLiveSummary() });

    const intro = screen.getByTestId("wrapped-stage-intro");
    const heading = within(intro).getByRole("heading", {
      level: 1,
      name: "Your 2026 LingerX Wrapped",
    });
    expect(heading).toHaveAttribute("aria-label", "Your 2026 LingerX Wrapped");
    expect(
      heading.querySelectorAll(".lxw-intro-word-bright[aria-hidden='true']"),
    ).toHaveLength(2);
    expect(screen.getByTestId("wrapped-period-30d")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    fireEvent.click(screen.getByTestId("wrapped-period-30d"));
    expect(screen.getByTestId("wrapped-period-30d")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("isolates inactive Wrapped stages from the accessibility tree and keyboard focus", async () => {
    await setLanguage("en");
    renderWrappedPage({ summaryResponse: makeRichLiveSummary() });

    const stageIds = [
      "wrapped-stage-intro",
      "wrapped-stage-rhythm",
      "wrapped-stage-crew",
      "wrapped-stage-local",
      "wrapped-stage-wallpaper",
      "wrapped-stage-summary",
    ];
    expect(screen.getByTestId("wrapped-stage-intro")).toHaveAttribute(
      "aria-hidden",
      "false",
    );
    expect(screen.getByTestId("wrapped-stage-intro")).not.toHaveAttribute(
      "inert",
    );
    for (const stageId of stageIds.slice(1)) {
      expect(screen.getByTestId(stageId)).toHaveAttribute(
        "aria-hidden",
        "true",
      );
      expect(screen.getByTestId(stageId)).toHaveAttribute("inert", "");
    }

    const start = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    expect(screen.getByTestId("wrapped-stage-intro")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(screen.getByTestId("wrapped-stage-rhythm")).toHaveAttribute(
      "aria-hidden",
      "false",
    );
    expect(screen.getByTestId("wrapped-stage-rhythm")).not.toHaveAttribute(
      "inert",
    );
  });

  it("localizes default names and channel IDs in zh-CN and formats Act 5 counts", async () => {
    await setLanguage("zh-CN");
    const summary = makeRichLiveSummary();
    summary.crew.topAgents[0]!.name = "New Agent";
    summary.crew.highlightRoom!.title = "New Agent";
    summary.rhythm.afterHoursAutonomyCount = 5707;
    const zhText = zhCN.wrappedLingerx;
    summary.localAutonomy.channelsUsed = [
      { id: "wechat", label: "WeChat", active: true },
      { id: "mobile", label: "Mobile", active: true },
      { id: "mobile_app", label: "Mobile App", active: true },
      { id: "dingtalk", label: "DingTalk", active: true },
      { id: "unknown_channel", label: "Custom Channel", active: true },
      { id: "constructor", label: "Constructor Channel", active: true },
      { id: "toString", label: "ToString Channel", active: true },
      { id: "valueOf", label: "ValueOf Channel", active: true },
    ];
    renderWrappedPage({ summaryResponse: summary });

    const start = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    fireEvent.click(screen.getByTestId("wrapped-pill-2"));
    const act2 = screen.getByTestId("wrapped-stage-crew");
    expect(
      within(act2).getAllByText(zhCN.starterAgent.newAgentName).length,
    ).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByTestId("wrapped-pill-3"));
    const act3 = screen.getByTestId("wrapped-stage-local");
    expect(within(act3).getByText(zhText.act3ChannelWechat)).toBeVisible();
    expect(within(act3).getAllByText(zhText.act3ChannelMobile)).toHaveLength(2);
    expect(within(act3).getByText(zhText.act3ChannelDingTalk)).toBeVisible();
    expect(within(act3).getByText("Custom Channel")).toBeVisible();
    expect(within(act3).getByText("Constructor Channel")).toBeVisible();
    expect(within(act3).getByText("ToString Channel")).toBeVisible();
    expect(within(act3).getByText("ValueOf Channel")).toBeVisible();

    fireEvent.click(screen.getByTestId("wrapped-pill-5"));
    const act5 = screen.getByTestId("wrapped-stage-summary");
    expect(
      within(act5).getAllByText(zhCN.starterAgent.newAgentName),
    ).toHaveLength(2);
    expect(within(act5).getByText("5,707")).toBeVisible();
    fireEvent.click(screen.getByTestId("wrapped-privacy-btn"));
    expect(screen.getByTestId("wrapped-popover-period-year")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("wrapped-popover-period-30d")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("sends IANA tz, navigates all 5 acts with active-only canvases, enforces full Privacy Blur across every act, and opens highlight room", async () => {
    const observedUrls: URL[] = [];
    const summaryWithNullAutoRate = makeRichLiveSummary({
      localAutonomy: {
        ...makeRichLiveSummary().localAutonomy,
        automationSuccessRate: null,
        enabledSkillsCount: 9,
      },
    });
    renderWrappedPage({
      summaryResponse: summaryWithNullAutoRate,
      wrappedHandler: ({ url }) => {
        observedUrls.push(url);
        return summaryWithNullAutoRate;
      },
      networkActivityResponse: {
        enabled: true,
        events: [
          // Duplicate request id across active + complete MUST merge into 1 local request.
          {
            id: "req-local-1",
            at: 1_700_000_001_000,
            source: "daemon",
            kind: "model",
            target: "127.0.0.1",
            state: "active",
            boundary: "local",
            sent: 120,
            received: 0,
            estimated: false,
          },
          {
            id: "req-local-1",
            at: 1_700_000_002_000,
            source: "daemon",
            kind: "model",
            target: "127.0.0.1",
            state: "complete",
            boundary: "local",
            sent: 0,
            received: 840,
            estimated: false,
          },
          // Internet external request.
          {
            id: "req-internet-1",
            at: 1_700_000_003_000,
            source: "daemon",
            kind: "model",
            target: "api.openai.com",
            state: "complete",
            boundary: "internet",
            sent: 240,
            received: 600,
            estimated: false,
          },
          // Proxy and unknown MUST NOT be misclassified as local!
          {
            id: "req-proxy-1",
            at: 1_700_000_004_000,
            source: "daemon",
            kind: "http",
            target: "proxy.corp",
            state: "complete",
            boundary: "proxy",
            sent: 100,
            received: 100,
            estimated: false,
          },
          {
            id: "req-unknown-1",
            at: 1_700_000_005_000,
            source: "daemon",
            kind: "http",
            target: "…",
            state: "complete",
            boundary: "unknown",
            sent: 50,
            received: 50,
            estimated: true,
          },
        ],
      },
    });

    const startBtn = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    expect(observedUrls[0]?.searchParams.get("tz")).toBeTruthy();

    // Active-only shader mount on Intro: only Intro canvas exists (not 7 resident WebGL contexts).
    expect(document.querySelectorAll(".lxw-intro-shader-canvas")).toHaveLength(
      1,
    );
    expect(document.querySelectorAll(".lxw-hero-shader-canvas")).toHaveLength(
      0,
    );

    fireEvent.click(startBtn);

    // Act 1
    const act1 = screen.getByTestId("wrapped-stage-rhythm");
    expect(act1).toHaveClass("is-active");
    expect(within(act1).getByText("420")).toBeVisible();
    expect(within(act1).getByText("11 PM")).toBeVisible();
    // Intro canvas unmounted, only Act 1 hero canvas mounted.
    expect(document.querySelectorAll(".lxw-intro-shader-canvas")).toHaveLength(
      0,
    );
    expect(document.querySelectorAll(".lxw-hero-shader-canvas")).toHaveLength(
      1,
    );

    // Act 2
    fireEvent.click(screen.getByTestId("wrapped-pill-2"));
    const act2 = screen.getByTestId("wrapped-stage-crew");
    expect(act2).toHaveClass("is-active");
    expect(within(act2).getByText("Core Architecture Review")).toBeVisible();
    expect(
      within(act2).getByText(/3 active agents in this window/i),
    ).toBeVisible();

    // Act 3: nullable automationSuccessRate, separate enabled skills, deduplicated daemon telemetry
    fireEvent.click(screen.getByTestId("wrapped-pill-3"));
    const act3 = screen.getByTestId("wrapped-stage-local");
    expect(act3).toHaveClass("is-active");
    expect(
      within(act3).getByText("Outcome history not recorded"),
    ).toBeVisible();
    expect(within(act3).queryByText(/0% succeeded/i)).toBeNull();
    expect(
      within(act3).getByTestId("wrapped-enabled-skills-config"),
    ).toHaveTextContent(/Enabled skills \(current workspace\).*9/);
    const daemonPill = await within(act3).findByTestId(
      "wrapped-daemon-telemetry-pill",
    );
    expect(daemonPill).toHaveTextContent(
      "Live runtime · 1 local · 1 external · 2 proxy/unknown",
    );

    // Enable Privacy Blur via Popover and audit Acts 3 -> 4 -> 5 -> 2 -> 1
    fireEvent.click(screen.getByTestId("wrapped-privacy-btn"));
    fireEvent.click(screen.getByTestId("wrapped-toggle-privacy"));
    expect(screen.getByTestId("wrapped-lingerx-page")).toHaveClass(
      "is-privacy",
    );

    // Act 3 masked: daemon request counts, enabled skills, purity text & dot bar masked
    expect(daemonPill).not.toHaveTextContent("1 local");
    expect(
      within(act3).getByTestId("wrapped-enabled-skills-config"),
    ).not.toHaveTextContent("9");
    expect(within(act3).queryByText("84%")).toBeNull();
    expect(
      act3.querySelector('.lxw-purity-dot-bar[data-privacy-masked="true"]'),
    ).not.toBeNull();
    expect(act3.querySelectorAll(".lxw-purity-dot.is-local")).toHaveLength(0);

    // Act 4 masked: ALL 6 synthesis telemetry rows masked
    fireEvent.click(screen.getByTestId("wrapped-pill-4"));
    const act4 = screen.getByTestId("wrapped-stage-wallpaper");
    expect(act4).toHaveClass("is-active");
    expect(within(act4).queryByText("62%")).toBeNull();
    expect(within(act4).queryByText("84%")).toBeNull();
    expect(within(act4).queryByText("#3.142")).toBeNull();
    expect(within(act4).queryByText("612")).toBeNull();

    // Act 5 masked: peak hour, weekday, agent, room, local purity, streak, totals, AND analog clock hand masked to 12:00
    fireEvent.click(screen.getByTestId("wrapped-pill-5"));
    const act5 = screen.getByTestId("wrapped-stage-summary");
    expect(act5).toHaveClass("is-active");
    expect(within(act5).queryByText("Another Me")).toBeNull();
    expect(within(act5).queryByText("Core Architecture Review")).toBeNull();
    expect(within(act5).queryByText("11 PM")).toBeNull();
    expect(within(act5).queryByText("Thursday")).toBeNull();
    expect(within(act5).queryByText("84%")).toBeNull();
    expect(act5.querySelector(".lxw-obj-clock")).toHaveAttribute(
      "data-hour-angle",
      "0",
    );

    // Act 2 masked: active agents count, peak label, AND TimelineBarChart geometry masked (zero .is-peak, neutral bar height)
    fireEvent.click(screen.getByTestId("wrapped-pill-2"));
    expect(within(act2).queryByText("Core Architecture Review")).toBeNull();
    expect(
      within(act2).queryByText(/3 active agents in this window/i),
    ).toBeNull();
    expect(within(act2).queryByText("Nov")).toBeNull();
    expect(
      act2.querySelector('.lxw-month-chart[data-privacy-masked="true"]'),
    ).not.toBeNull();
    expect(act2.querySelectorAll(".lxw-month-col.is-peak")).toHaveLength(0);
    const maskedPeakBar = act2.querySelectorAll(".lxw-month-bar-fill")[10];
    expect(maskedPeakBar?.getAttribute("style")).not.toContain("100%");

    // Act 1 masked: HourlyDotMatrixChart geometry masked (zero .is-peak dots, peak hour 23 NOT full 20 dots)
    fireEvent.click(screen.getByTestId("wrapped-pill-1"));
    expect(
      act1.querySelector('.lxw-dot-matrix-wrap[data-privacy-masked="true"]'),
    ).not.toBeNull();
    expect(act1.querySelectorAll(".lxw-dot.is-peak")).toHaveLength(0);
    const maskedCol23 = act1.querySelectorAll(".lxw-dot-col")[23];
    expect(maskedCol23?.querySelectorAll(".lxw-dot.is-lit")).toHaveLength(5);

    // Turn Privacy Blur off and click Open Thread -> navigates to real room
    fireEvent.click(screen.getByTestId("wrapped-pill-2"));
    fireEvent.click(screen.getByTestId("wrapped-privacy-btn"));
    fireEvent.click(screen.getByTestId("wrapped-toggle-privacy"));
    fireEvent.click(screen.getByTestId("wrapped-open-highlight-room"));
    expect(await screen.findByTestId("location-echo")).toHaveTextContent(
      "/t/ten_1/rooms/room_highlight_42",
    );
  });

  it("defers daemon telemetry until Act 3 and degrades cleanly from Live runtime to stale/offline on disconnect", async () => {
    let airgapCalls = 0;
    let disconnected = false;
    const { queryClient } = renderWrappedPage({
      summaryResponse: makeRichLiveSummary(),
      airgapResponse: () => {
        airgapCalls += 1;
        if (disconnected) {
          return new Response("offline", { status: 503 });
        }
        return { enabled: false, locked_by_enterprise: false };
      },
      networkActivityResponse: () => {
        if (disconnected) {
          return new Response("offline", { status: 503 });
        }
        return {
          enabled: true,
          events: [
            {
              id: "req-live-1",
              at: 1_700_000_001_000,
              source: "daemon",
              kind: "model",
              target: "127.0.0.1",
              state: "complete",
              boundary: "local",
              sent: 100,
              received: 200,
              estimated: false,
            },
          ],
        };
      },
    });

    const startBtn = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    // Must NOT eagerly probe daemon telemetry while still on Intro.
    expect(airgapCalls).toBe(0);

    fireEvent.click(startBtn);
    fireEvent.click(screen.getByTestId("wrapped-pill-3"));
    const pill = await screen.findByTestId("wrapped-daemon-telemetry-pill");
    expect(airgapCalls).toBeGreaterThanOrEqual(1);
    expect(pill).toHaveAttribute("data-telemetry-status", "live");
    expect(pill).toHaveTextContent("Live runtime · Zero external egress");

    // Simulate daemon disconnect on next live refresh -> MUST stop claiming "Live runtime".
    disconnected = true;
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: ["wrapped-lingerx", "local-telemetry"],
      });
    });

    await waitFor(() => {
      expect(pill).toHaveAttribute("data-telemetry-status", "stale");
      expect(pill).not.toHaveTextContent(/Live runtime/i);
      expect(pill).toHaveTextContent(/Runtime snapshot stale/i);
    });
  });

  it("never claims zero external egress when daemon network-activity fails or has no events while airgap is off", async () => {
    renderWrappedPage({
      summaryResponse: makeRichLiveSummary(),
      networkActivityResponse: () =>
        new Response("daemon down", { status: 503 }),
    });

    const startBtn = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    fireEvent.click(startBtn);
    fireEvent.click(screen.getByTestId("wrapped-pill-3"));

    const pill = await screen.findByTestId("wrapped-daemon-telemetry-pill");
    expect(pill).toHaveTextContent(
      "Live runtime · Network telemetry unavailable",
    );
    expect(pill).not.toHaveTextContent(/Zero external egress/i);
  });

  it("renders offline/stale (never Live runtime) on Desktop when daemon snapshot is null despite TeamHub airgap HTTP 200", async () => {
    const liveDaemonEvent = {
      id: "req-desktop-daemon-1",
      at: 1_700_000_001_000,
      source: "daemon",
      kind: "model",
      target: "127.0.0.1",
      state: "complete",
      boundary: "local",
      sent: 100,
      received: 200,
      estimated: false,
    };

    // Case 1: Initial load on Desktop with daemon = null + TeamHub airgap HTTP 200 (enabled: true) -> offline, never Live.
    const networkActivity = vi
      .fn()
      .mockResolvedValue({ updates: [], daemon: null });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      networkActivity,
    };

    const firstRender = renderWrappedPage({
      summaryResponse: makeRichLiveSummary(),
      airgapResponse: { enabled: true, locked_by_enterprise: false },
      networkActivityResponse: { enabled: true, events: [liveDaemonEvent] },
    });

    const startBtn1 = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn1).not.toBeDisabled());
    fireEvent.click(startBtn1);
    fireEvent.click(screen.getByTestId("wrapped-pill-3"));

    const offlinePill = await screen.findByTestId(
      "wrapped-daemon-telemetry-pill",
    );
    expect(networkActivity).toHaveBeenCalledWith(false);
    expect(offlinePill).toHaveAttribute("data-telemetry-status", "offline");
    expect(offlinePill).toHaveTextContent(/Runtime telemetry offline/i);
    expect(offlinePill).not.toHaveTextContent(/Live runtime/i);

    firstRender.unmount();

    // Case 2: Live on Desktop -> subsequent refresh returns daemon = null while airgap HTTP 200 stays healthy -> stale, never Live.
    let daemonOnline = true;
    const transitionBridge = vi.fn(async () => ({
      updates: [],
      daemon: daemonOnline ? [liveDaemonEvent] : null,
    }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      networkActivity: transitionBridge,
    };

    const { queryClient } = renderWrappedPage({
      summaryResponse: makeRichLiveSummary(),
      airgapResponse: { enabled: false, locked_by_enterprise: false },
      networkActivityResponse: { enabled: true, events: [] },
    });

    const startBtn2 = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn2).not.toBeDisabled());
    fireEvent.click(startBtn2);
    fireEvent.click(screen.getByTestId("wrapped-pill-3"));

    const pill = await screen.findByTestId("wrapped-daemon-telemetry-pill");
    expect(pill).toHaveAttribute("data-telemetry-status", "live");
    expect(pill).toHaveTextContent("Live runtime · Zero external egress");

    daemonOnline = false;
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: ["wrapped-lingerx", "local-telemetry"],
      });
    });

    await waitFor(() => {
      expect(pill).toHaveAttribute("data-telemetry-status", "stale");
      expect(pill).toHaveTextContent(/Runtime snapshot stale/i);
      expect(pill).not.toHaveTextContent(/Live runtime/i);
    });

    // Verify localized zh-CN stale/offline labels never carry the live-runtime prefix.
    const zhLivePrefix = zhCN.wrappedLingerx.act3DaemonAirgap.split(" · ")[0]!;
    expect(zhLivePrefix.length).toBeGreaterThan(0);
    expect(zhCN.wrappedLingerx.act3DaemonStale).not.toContain(zhLivePrefix);
    expect(zhCN.wrappedLingerx.act3DaemonOffline).not.toContain(zhLivePrefix);
  });

  it("expires Act 3 live telemetry to stale at the exact 30 s deadline when a subsequent refresh hangs", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    vi.setSystemTime(new Date("2026-12-16T10:00:00.000Z"));
    let airgapCalls = 0;
    let releaseHangingAirgap: () => void = () => {};
    try {
      renderWrappedPage({
        summaryResponse: makeRichLiveSummary(),
        airgapResponse: () => {
          airgapCalls += 1;
          if (airgapCalls === 1) {
            return { enabled: false, locked_by_enterprise: false };
          }
          return new Promise<Record<string, unknown>>((resolve) => {
            releaseHangingAirgap = () =>
              resolve({ enabled: false, locked_by_enterprise: false });
          });
        },
        networkActivityResponse: () => {
          if (airgapCalls === 1) {
            return {
              enabled: true,
              events: [
                {
                  id: "req-deadline-1",
                  at: 1_700_000_001_000,
                  source: "daemon",
                  kind: "model",
                  target: "127.0.0.1",
                  state: "complete",
                  boundary: "local",
                  sent: 64,
                  received: 128,
                  estimated: false,
                },
              ],
            };
          }
          return new Promise<Record<string, unknown>>(() => {
            // Intentionally hangs past the 30 s freshness deadline.
          });
        },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const startBtn = screen.getByTestId("wrapped-get-started");
      expect(startBtn).not.toBeDisabled();

      fireEvent.click(startBtn);
      fireEvent.click(screen.getByTestId("wrapped-pill-3"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const pill = screen.getByTestId("wrapped-daemon-telemetry-pill");
      expect(pill).toHaveAttribute("data-telemetry-status", "live");
      expect(pill).toHaveTextContent("Live runtime · Zero external egress");

      // Advance to 29,999 ms: polling has triggered a hanging 2nd refresh, still live right before deadline.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(29_999);
      });
      expect(airgapCalls).toBeGreaterThanOrEqual(2);
      expect(pill).toHaveAttribute("data-telemetry-status", "live");

      // Advance final 1 ms (30,000 ms exact deadline): flips immediately from Live -> Stale while refetch still hangs.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(pill).toHaveAttribute("data-telemetry-status", "stale");
      expect(pill).toHaveTextContent(/Runtime snapshot stale/i);
      expect(pill).not.toHaveTextContent(/Live runtime/i);
    } finally {
      releaseHangingAirgap();
      vi.useRealTimers();
    }
  });

  it("aborts superseded period requests, shows no stale cross-period data, gates navigation on query failure, and recovers on Retry", async () => {
    let callCount = 0;
    const signals: AbortSignal[] = [];
    let releaseSlow30d!: () => void;

    renderWrappedPage({
      wrappedHandler: ({ request, url }) => {
        callCount += 1;
        signals.push(request.signal);
        const period = url.searchParams.get("period");
        if (callCount === 1) {
          return new Response("backend unavailable", { status: 500 });
        }
        if (period === "30d" && callCount === 3) {
          return new Promise<WrappedSummary>((resolve) => {
            releaseSlow30d = () =>
              resolve(
                makeRichLiveSummary({
                  meta: { ...makeRichLiveSummary().meta, period: "30d" },
                  rhythm: {
                    ...makeRichLiveSummary().rhythm,
                    totalMessages: 77,
                  },
                }),
              );
          });
        }
        return makeRichLiveSummary();
      },
    });

    // Call 1 failed -> error card + Retry visible, keyboard navigation blocked.
    expect(await screen.findByTestId("wrapped-error-card")).toBeVisible();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "2" });
    expect(screen.getByTestId("wrapped-stage-intro")).toHaveClass("is-active");

    // Click Retry -> Call 2 succeeds.
    fireEvent.click(screen.getByTestId("wrapped-retry-btn"));
    const startBtn = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    fireEvent.click(startBtn);
    expect(screen.getByTestId("wrapped-stage-rhythm")).toHaveClass("is-active");
    expect(
      within(screen.getByTestId("wrapped-stage-rhythm")).getByText("420"),
    ).toBeVisible();

    // Switch period to 30d inside popover -> Call 3 hangs; stage MUST show loading guard (NEVER stale 420 from year!).
    fireEvent.click(screen.getByTestId("wrapped-privacy-btn"));
    fireEvent.click(screen.getByTestId("wrapped-popover-period-30d"));
    expect(await screen.findByTestId("wrapped-stage-loading")).toBeVisible();
    expect(screen.queryByText("420")).toBeNull();
    expect(screen.getByTestId("wrapped-nav-continue")).toBeDisabled();

    // Rapidly switch back to year -> Call 3's AbortSignal fires cleanly!
    fireEvent.click(screen.getByTestId("wrapped-popover-period-year"));
    await waitFor(() => expect(signals[2]?.aborted).toBe(true));
    act(() => releaseSlow30d?.());
  });

  it("keeps long channels reachable, localizes the stamp and names each privacy control above the footer", async () => {
    await setLanguage("zh-CN");
    const summary = makeRichLiveSummary();
    const labels = Array.from(
      { length: 14 },
      (_, i) =>
        `Channel_${i}_${zhCN.wrappedLingerx.act3ChannelsLabel.repeat(12)}🚀`,
    );
    summary.localAutonomy.channelsUsed = labels.map((label) => ({
      id: label,
      label,
      active: true,
    }));
    renderWrappedPage({ summaryResponse: summary });
    const start = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    fireEvent.click(screen.getByTestId("wrapped-pill-3"));
    const stage = screen.getByTestId("wrapped-stage-local");
    const text = zhCN.wrappedLingerx;
    expect(stage.querySelector(".lxw-hero-stamp")).toHaveTextContent(
      text.heroStamp,
    );
    const channels = within(stage).getByRole("region", {
      name: text.act3ChannelsLabel,
    });
    expect(channels).toHaveClass("max-h-[168px]", "overflow-y-auto");
    expect(channels).toHaveAttribute("tabindex", "0");
    expect(within(channels).getByText(labels[13]!)).toBeVisible();
    channels.focus();
    expect(fireEvent.keyDown(channels, { key: " " })).toBe(true);
    expect(stage).toHaveClass("is-active");

    fireEvent.click(screen.getByTestId("wrapped-pill-5"));
    fireEvent.click(screen.getByTestId("wrapped-privacy-btn"));
    const popover = screen.getByRole("dialog", { name: text.popoverTitle });
    expect(popover).toHaveClass("absolute!", "bottom-2!");
    const viewport = popover.closest(".lxw-stage-viewport");
    expect(viewport).toContainElement(stage);
    expect(viewport).not.toContainElement(
      screen.getByTestId("wrapped-bottom-bar"),
    );
    for (const name of [text.popoverPrivacyLabel, text.popoverSampleLabel]) {
      expect(within(popover).getByRole("switch", { name })).toBeVisible();
    }
    expect(screen.getByTestId("wrapped-nav-back")).toHaveClass("size-10!");
    const pills = within(
      screen.getByTestId("wrapped-progress-pills"),
    ).getAllByRole("button");
    expect(pills).toHaveLength(5);
    for (const pill of pills) expect(pill).toHaveClass("h-11", "w-9");
  });

  it("exports once per same-frame pair and unlocks after settlement", async () => {
    const copy = vi
      .spyOn(exporter, "exportSummarySnapshot")
      .mockResolvedValue("copied");
    renderWrappedPage({ summaryResponse: makeRichLiveSummary() });
    const start = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    fireEvent.click(screen.getByTestId("wrapped-pill-5"));
    const button = screen.getByTestId("wrapped-copy-image");
    act(() => {
      button.click();
      button.click();
    });
    expect(copy).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(copy).toHaveBeenCalledTimes(2);
  });

  it("invokes Desktop wrapped:setWallpaper IPC and displays both apply failure error and saved path", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((
      kind: string,
    ) =>
      kind === "2d"
        ? createMockCanvas2DContext([])
        : null) as typeof HTMLCanvasElement.prototype.getContext);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    );

    const setWallpaper = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        path: "/tmp/wallpapers/applied.png",
      })
      .mockResolvedValueOnce({
        ok: false,
        path: "/tmp/wallpapers/fallback.png",
        error: "osascript permission denied",
      });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      wrapped: { setWallpaper },
    };

    renderWrappedPage({ summaryResponse: makeRichLiveSummary() });
    const startBtn = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    fireEvent.click(startBtn);

    // Jump to Act 4 (Wallpaper) and skip orb ceremony
    fireEvent.click(screen.getByTestId("wrapped-pill-4"));
    fireEvent.click(screen.getByTestId("wrapped-nav-continue"));

    const setBtn = await screen.findByTestId("wrapped-set-wallpaper");
    expect(setBtn).toBeVisible();
    expect(screen.queryByTestId("wrapped-preview-desktop")).toBeNull();

    act(() => {
      setBtn.click();
      setBtn.click();
    });
    expect(setBtn).toBeDisabled();
    await waitFor(() => expect(setWallpaper).toHaveBeenCalledTimes(1));
    expect(setWallpaper).toHaveBeenCalledWith({
      dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
      filenameHint: "lingerx-wrapped-2026-emerald",
    });
    expect(await screen.findByTestId("wrapped-toast")).toHaveTextContent(
      "Wallpaper applied to your desktop",
    );

    // 2nd click -> saved to disk, OS apply failed -> MUST show BOTH error and saved path
    fireEvent.click(setBtn);
    await waitFor(() => expect(setWallpaper).toHaveBeenCalledTimes(2));
    const toast = await screen.findByTestId("wrapped-toast");
    expect(toast).toHaveTextContent("osascript permission denied");
    expect(toast).toHaveTextContent("/tmp/wallpapers/fallback.png");
  });

  it("navigates safely to /rooms on close without in-app history and ignores modified or button-focused shortcuts", async () => {
    window.history.replaceState(null, "");
    renderWrappedPage({ summaryResponse: makeRichLiveSummary() });

    const startBtn = await screen.findByTestId("wrapped-get-started");
    await waitFor(() => expect(startBtn).not.toBeDisabled());

    // Modified shortcuts (Cmd+1, Ctrl+ArrowRight, Alt+ArrowLeft, Shift+ArrowRight, Cmd+P, Shift+P, Shift+M, Shift+1)
    // and IME composing events MUST be ignored consistently.
    const muteBtn = screen.getByTestId("wrapped-mute-btn");
    const initialMutePressed = muteBtn.getAttribute("aria-pressed");

    fireEvent.keyDown(window, { key: "p", metaKey: true });
    fireEvent.keyDown(window, { key: "P", shiftKey: true });
    fireEvent.keyDown(window, { key: "p", shiftKey: true });
    fireEvent.keyDown(window, { key: "p", isComposing: true });
    fireEvent.keyDown(window, { key: "p", keyCode: 229 });
    expect(screen.getByTestId("wrapped-lingerx-page")).not.toHaveClass(
      "is-privacy",
    );

    fireEvent.keyDown(window, { key: "M", shiftKey: true });
    fireEvent.keyDown(window, { key: "m", shiftKey: true });
    fireEvent.keyDown(window, { key: "m", isComposing: true });
    fireEvent.keyDown(window, { key: "m", keyCode: 229 });
    expect(muteBtn.getAttribute("aria-pressed")).toBe(initialMutePressed);

    fireEvent.keyDown(window, { key: "1", metaKey: true });
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    fireEvent.keyDown(window, { key: "1", shiftKey: true });
    fireEvent.keyDown(window, { key: "1", isComposing: true });
    expect(screen.getByTestId("wrapped-stage-intro")).toHaveClass("is-active");
    fireEvent.keyDown(window, { key: "ArrowRight", ctrlKey: true });
    expect(screen.getByTestId("wrapped-stage-intro")).toHaveClass("is-active");
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    expect(screen.getByTestId("wrapped-stage-intro")).toHaveClass("is-active");
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    expect(screen.getByTestId("wrapped-stage-intro")).toHaveClass("is-active");

    // Unmodified p and m still work when no modifiers / IME composition are active.
    fireEvent.keyDown(window, { key: "p" });
    expect(screen.getByTestId("wrapped-lingerx-page")).toHaveClass(
      "is-privacy",
    );
    fireEvent.keyDown(window, { key: "p" });
    expect(screen.getByTestId("wrapped-lingerx-page")).not.toHaveClass(
      "is-privacy",
    );
    fireEvent.keyDown(window, { key: "m" });
    expect(muteBtn.getAttribute("aria-pressed")).not.toBe(initialMutePressed);
    fireEvent.keyDown(window, { key: "m" });
    expect(muteBtn.getAttribute("aria-pressed")).toBe(initialMutePressed);

    // Space / shortcut keys when focus is inside a button MUST be ignored.
    startBtn.focus();
    fireEvent.keyDown(startBtn, { key: " " });
    fireEvent.keyDown(startBtn, { key: "2" });
    expect(screen.getByTestId("wrapped-stage-intro")).toHaveClass("is-active");

    // Navigate to Act 1 -> verify Alt+ArrowLeft does NOT go back to Intro.
    fireEvent.click(startBtn);
    expect(screen.getByTestId("wrapped-stage-rhythm")).toHaveClass("is-active");
    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    expect(screen.getByTestId("wrapped-stage-rhythm")).toHaveClass("is-active");

    // Navigate to Act 4 -> verify modified & IME composing Enter/Space on orb trigger do NOT reveal wallpaper.
    fireEvent.click(screen.getByTestId("wrapped-pill-4"));
    const act4 = screen.getByTestId("wrapped-stage-wallpaper");
    const orbTrigger = screen.getByTestId("wrapped-orb-reveal-trigger");
    fireEvent.keyDown(orbTrigger, { key: " ", ctrlKey: true });
    fireEvent.keyDown(orbTrigger, { key: "Enter", metaKey: true });
    fireEvent.keyDown(orbTrigger, { key: " ", altKey: true });
    fireEvent.keyDown(orbTrigger, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(orbTrigger, { key: " ", shiftKey: true });
    fireEvent.keyDown(orbTrigger, { key: "Enter", isComposing: true });
    fireEvent.keyDown(orbTrigger, { key: " ", isComposing: true });
    fireEvent.keyDown(orbTrigger, { key: "Enter", keyCode: 229 });
    expect(act4).not.toHaveClass("is-revealed");
    fireEvent.keyDown(orbTrigger, { key: "Enter" });
    expect(act4).toHaveClass("is-revealed");

    // Closing with no in-app history falls back to /t/ten_1/rooms (not bare /t/ten_1).
    fireEvent.click(screen.getByTestId("wrapped-close-btn"));
    expect(await screen.findByTestId("location-echo")).toHaveTextContent(
      "/t/ten_1/rooms",
    );
  });

  it("gates WrappedGiftBanner strictly to Dec 1–Jan 15 while keeping Settings About entry available year-round", async () => {
    const { rerender } = render(
      <MemoryRouter initialEntries={["/t/ten_1/settings/about"]}>
        <Routes>
          <Route
            element={
              <div>
                <WrappedBanner now={new Date("2026-06-15T12:00:00Z")} />
                <WrappedGiftBanner
                  now={new Date("2026-06-15T12:00:00Z")}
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

    // Outside season (June 15): gift banner MUST NOT render; permanent Settings › About button stays visible.
    expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();
    expect(screen.getByTestId("about-open-wrapped")).toBeVisible();

    // Inside season (Dec 16): gift banner renders and persists dismissal.
    rerender(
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

    const giftBanner = screen.getByTestId("wrapped-gift-banner");
    expect(giftBanner).toBeVisible();
    expect(giftBanner).toHaveAttribute("data-desktop-no-drag", "");
    expect(giftBanner).toHaveAccessibleName(
      "Your 2026 LingerX Wrapped is ready",
    );
    fireEvent.click(screen.getByTestId("wrapped-gift-banner-dismiss"));
    expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();

    fireEvent.click(screen.getByTestId("about-open-wrapped"));
    expect(await screen.findByTestId("location-echo")).toHaveTextContent(
      "/t/ten_1/wrapped",
    );
  });

  it("keeps RoomShell on /wrapped instead of auto-redirecting when a gated workspace provisions Another Me", async () => {
    let provisioned = false;
    let anotherMeFetchCount = 0;
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => {
      anotherMeFetchCount += 1;
      return provisioned
        ? {
            agent_actor_id: "actor-am-1",
            room_id: "room-am-1",
            status: "ready",
          }
        : {
            agent_actor_id: null,
            room_id: "room-am-1",
            status: "unpaired",
          };
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId",
          element: <RoomShell />,
          children: [{ path: "*", element: <p>Shell content</p> }],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={<p>Loading</p>}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole(
      "button",
      { name: "Open Room navigation" },
      { timeout: 10_000 },
    );

    await act(async () => {
      await router.navigate("/t/tenant-northstar/wrapped");
    });
    expect(router.state.location.pathname).toBe("/t/tenant-northstar/wrapped");
    const fetchesBefore = anotherMeFetchCount;

    provisioned = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: anotherMeQueryKey("tenant-northstar"),
      });
    });

    await waitFor(() => {
      expect(anotherMeFetchCount).toBeGreaterThan(fetchesBefore);
      expect(
        queryClient.getQueryData<{ status?: string }>(
          anotherMeQueryKey("tenant-northstar"),
        )?.status,
      ).toBe("ready");
    });
    expect(router.state.location.pathname).toBe("/t/tenant-northstar/wrapped");
  });

  it("gives DesktopPreviewModal an accessible name, Escape close with stopPropagation, Tab focus trap, and focus restoration", async () => {
    const parentEscape = vi.fn();
    const onParentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") parentEscape(event);
    };
    window.addEventListener("keydown", onParentKeyDown);
    try {
      function PreviewHarness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button onClick={() => setOpen(true)} type="button">
              Preview on desktop
            </button>
            <DesktopPreviewModal
              onClose={() => setOpen(false)}
              onSave={vi.fn()}
              onSelectPalette={vi.fn()}
              open={open}
              paletteId="crimson"
              previewDataUrl="data:image/png;base64,iVBORw0KGgo="
            />
          </>
        );
      }

      render(<PreviewHarness />);
      const opener = screen.getByRole("button", { name: "Preview on desktop" });
      opener.focus();
      fireEvent.click(opener);

      const dialog = screen.getByRole("dialog", {
        name: "Desktop Wallpaper Preview",
      });
      expect(dialog).toBeVisible();
      const modal = screen.getByTestId("wrapped-desktop-preview-modal");
      expect(modal.contains(document.activeElement)).toBe(true);

      // Tab and Shift+Tab wrap inside DesktopPreviewModal.
      fireEvent.keyDown(window, { key: "Tab" });
      expect(modal.contains(document.activeElement)).toBe(true);
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(modal.contains(document.activeElement)).toBe(true);

      // Escape closes modal, stops propagation, and restores focus to opener.
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() =>
        expect(
          screen.queryByTestId("wrapped-desktop-preview-modal"),
        ).toBeNull(),
      );
      expect(parentEscape).not.toHaveBeenCalled();
      await waitFor(() => expect(opener).toHaveFocus());
    } finally {
      window.removeEventListener("keydown", onParentKeyDown);
    }
  });
});
