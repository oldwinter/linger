import type { components } from "@linger/wire-contracts/teamhub-public/types";

export type WrappedSummary = components["schemas"]["WrappedSummaryResponse"];
export type WrappedPeriod = components["schemas"]["WrappedPeriod"];
export type WrappedArchetypeId = components["schemas"]["WrappedArchetypeId"];
export type WrappedPaletteId = components["schemas"]["WrappedPaletteId"];
export type WrappedFingerprint = components["schemas"]["WrappedFingerprint"];
export type WrappedStoryData = components["schemas"]["WrappedStoryData"];
export type WrappedModelFamily = components["schemas"]["WrappedModelFamily"];
export type WrappedDeviceKind = components["schemas"]["WrappedDeviceKind"];

export type WrappedStageId =
  | "intro"
  | "rhythm"
  | "crew"
  | "local"
  | "wallpaper"
  | "summary";

export const WRAPPED_STAGES: readonly WrappedStageId[] = [
  "intro",
  "rhythm",
  "crew",
  "local",
  "wallpaper",
  "summary",
] as const;

export const WRAPPED_PALETTES: readonly WrappedPaletteId[] = [
  "crimson",
  "orchid",
  "emerald",
  "cobalt",
] as const;

export interface WrappedLocalDaemonTelemetry {
  readonly reachable: boolean;
  readonly daemonHealthy: boolean;
  readonly airgapKnown: boolean;
  readonly airGapped: boolean;
  readonly activityAvailable: boolean;
  readonly localRequestCount: number;
  readonly offDeviceRequestCount: number;
  readonly unknownOrProxyRequestCount: number;
  readonly blockedRequestCount: number;
  readonly totalObservedRequests: number;
  readonly zeroEgressObserved: boolean;
}

export interface FlutedShaderConfig {
  readonly colorA: [number, number, number];
  readonly colorB: [number, number, number];
  readonly accent: [number, number, number];
  readonly ribs: number;
  readonly spotlight: number;
  readonly chiaroscuro: number;
  readonly grain: number;
  readonly seed: number;
  readonly brightness: number;
  readonly focusOffset: [number, number];
}

export const PALETTE_SWATCH_COLORS: Readonly<Record<WrappedPaletteId, string>> =
  {
    crimson: "#ff5545",
    orchid: "#ec22a6",
    emerald: "#10b981",
    cobalt: "#3b82f6",
  };

const PALETTE_BASE_SHADERS: Readonly<
  Record<
    WrappedPaletteId,
    Pick<FlutedShaderConfig, "colorA" | "colorB" | "accent" | "brightness">
  >
> = {
  crimson: {
    colorA: [0.88, 0.065, 0.045],
    colorB: [0.24, 0.015, 0.018],
    accent: [1.0, 0.34, 0.22],
    brightness: 1.08,
  },
  orchid: {
    colorA: [0.82, 0.075, 0.58],
    colorB: [0.2, 0.025, 0.36],
    accent: [1.0, 0.44, 0.9],
    brightness: 1.06,
  },
  emerald: {
    colorA: [0.06, 0.72, 0.49],
    colorB: [0.02, 0.19, 0.16],
    accent: [0.34, 0.96, 0.72],
    brightness: 1.06,
  },
  cobalt: {
    colorA: [0.16, 0.46, 0.96],
    colorB: [0.03, 0.1, 0.28],
    accent: [0.5, 0.78, 1.0],
    brightness: 1.06,
  },
};

function finiteNum(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isRecord(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function normalizeWrappedSummary(
  raw: WrappedSummary | null | undefined,
  fallbackYear: number = new Date().getFullYear(),
  fallbackPeriod: WrappedPeriod = "year",
): WrappedSummary {
  const hourlyRaw = Array.isArray(raw?.rhythm?.hourlyActivity)
    ? raw.rhythm.hourlyActivity
    : [];
  const hourlyActivity = Array.from({ length: 24 }, (_, idx) =>
    Math.max(0, Math.round(finiteNum(hourlyRaw[idx], 0))),
  );

  const period: WrappedPeriod =
    raw?.meta?.period === "year" || raw?.meta?.period === "30d"
      ? raw.meta.period
      : fallbackPeriod;
  const year = Math.max(
    2024,
    Math.round(finiteNum(raw?.meta?.year, fallbackYear)),
  );
  const availableYears =
    Array.isArray(raw?.meta?.availableYears) &&
    raw.meta.availableYears.length > 0
      ? raw.meta.availableYears.map((y) => Math.round(finiteNum(y, year)))
      : [year];

  const defaultTimelineLen = period === "30d" ? 30 : 12;
  const rawLabels = Array.isArray(raw?.crew?.timelineLabels)
    ? raw.crew.timelineLabels
    : [];
  const rawCounts = Array.isArray(raw?.crew?.timelineCounts)
    ? raw.crew.timelineCounts
    : [];
  const timelineLabels =
    rawLabels.length > 0
      ? rawLabels.map((item, idx) =>
          typeof item === "string" ? item : String(idx + 1).padStart(2, "0"),
        )
      : Array.from({ length: defaultTimelineLen }, (_, idx) =>
          String(idx + 1).padStart(2, "0"),
        );
  const timelineCounts = timelineLabels.map((_, idx) =>
    Math.max(0, Math.round(finiteNum(rawCounts[idx], 0))),
  );

  const rawPalette = raw?.fingerprint?.recommendedPalette;
  const recommendedPalette: WrappedPaletteId =
    rawPalette === "crimson" ||
    rawPalette === "orchid" ||
    rawPalette === "emerald" ||
    rawPalette === "cobalt"
      ? rawPalette
      : "crimson";

  const rawArchetype = raw?.crew?.archetype?.id;
  const archetypeId: WrappedArchetypeId =
    rawArchetype === "night_architect" ||
    rawArchetype === "orchestrator" ||
    rawArchetype === "local_sovereign" ||
    rawArchetype === "automation_artisan" ||
    rawArchetype === "steady_builder"
      ? rawArchetype
      : "steady_builder";

  const nightOwl = clamp01(finiteNum(raw?.fingerprint?.nightOwl, 0));
  const localPurity = clamp01(finiteNum(raw?.fingerprint?.localPurity, 0));
  const crewBreadth = clamp01(finiteNum(raw?.fingerprint?.crewBreadth, 0));
  const autonomyDensity = clamp01(
    finiteNum(raw?.fingerprint?.autonomyDensity, 0),
  );

  return {
    meta: {
      period,
      year,
      availableYears,
      generatedAt: raw?.meta?.generatedAt || new Date().toISOString(),
      installedAt: raw?.meta?.installedAt,
      daysSinceInstall: Math.max(
        0,
        Math.round(finiteNum(raw?.meta?.daysSinceInstall, 0)),
      ),
      activeDays: Math.max(0, Math.round(finiteNum(raw?.meta?.activeDays, 0))),
      longestStreakDays: Math.max(
        0,
        Math.round(finiteNum(raw?.meta?.longestStreakDays, 0)),
      ),
      isSparse: Boolean(raw?.meta?.isSparse ?? true),
      totalEvents: Math.max(
        0,
        Math.round(finiteNum(raw?.meta?.totalEvents, 0)),
      ),
      coverage: {
        hasMessages: Boolean(raw?.meta?.coverage?.hasMessages),
        hasAgentRuns: Boolean(raw?.meta?.coverage?.hasAgentRuns),
        hasAutomations: Boolean(raw?.meta?.coverage?.hasAutomations),
        hasModelUsage: Boolean(raw?.meta?.coverage?.hasModelUsage),
        hasKnowledgeGrowth: Boolean(raw?.meta?.coverage?.hasKnowledgeGrowth),
        hasChannels: Boolean(raw?.meta?.coverage?.hasChannels),
      },
    },
    rhythm: {
      totalMessages: Math.max(
        0,
        Math.round(finiteNum(raw?.rhythm?.totalMessages, 0)),
      ),
      totalUserMessages: Math.max(
        0,
        Math.round(finiteNum(raw?.rhythm?.totalUserMessages, 0)),
      ),
      totalAgentRuns: Math.max(
        0,
        Math.round(finiteNum(raw?.rhythm?.totalAgentRuns, 0)),
      ),
      hourlyActivity,
      peakHour: Math.min(
        23,
        Math.max(0, Math.round(finiteNum(raw?.rhythm?.peakHour, 0))),
      ),
      peakWeekday: Math.min(
        6,
        Math.max(0, Math.round(finiteNum(raw?.rhythm?.peakWeekday, 0))),
      ),
      afterHoursAutonomyCount: Math.max(
        0,
        Math.round(finiteNum(raw?.rhythm?.afterHoursAutonomyCount, 0)),
      ),
      afterHoursAutonomyRatio: clamp01(
        finiteNum(raw?.rhythm?.afterHoursAutonomyRatio, 0),
      ),
      topActions: Array.isArray(raw?.rhythm?.topActions)
        ? raw.rhythm.topActions.filter(isRecord).map((a) => ({
            id: String(a.id),
            label: String(a.label),
            category: String(a.category),
            count: Math.max(0, Math.round(finiteNum(a.count, 0))),
          }))
        : [],
    },
    crew: {
      activeAgentsCount: Math.max(
        0,
        Math.round(finiteNum(raw?.crew?.activeAgentsCount, 0)),
      ),
      totalCollaborations: Math.max(
        0,
        Math.round(finiteNum(raw?.crew?.totalCollaborations, 0)),
      ),
      directVsDelegated: {
        direct: Math.max(
          0,
          Math.round(finiteNum(raw?.crew?.directVsDelegated?.direct, 0)),
        ),
        delegated: Math.max(
          0,
          Math.round(finiteNum(raw?.crew?.directVsDelegated?.delegated, 0)),
        ),
      },
      topAgents: Array.isArray(raw?.crew?.topAgents)
        ? raw.crew.topAgents.filter(isRecord).map((ag) => ({
            id: String(ag.id),
            name: String(ag.name),
            avatar: ag.avatar,
            role: String(ag.role),
            count: Math.max(0, Math.round(finiteNum(ag.count, 0))),
          }))
        : [],
      topPair: raw?.crew?.topPair
        ? {
            agentA: String(raw.crew.topPair.agentA),
            agentB: String(raw.crew.topPair.agentB),
            count: Math.max(
              0,
              Math.round(finiteNum(raw.crew.topPair.count, 0)),
            ),
          }
        : undefined,
      timelineLabels,
      timelineCounts,
      peakTimelineIndex: Math.min(
        Math.max(0, timelineCounts.length - 1),
        Math.max(0, Math.round(finiteNum(raw?.crew?.peakTimelineIndex, 0))),
      ),
      highlightRoom: raw?.crew?.highlightRoom
        ? {
            id: String(raw.crew.highlightRoom.id),
            title: String(raw.crew.highlightRoom.title),
            messageCount: Math.max(
              0,
              Math.round(finiteNum(raw.crew.highlightRoom.messageCount, 0)),
            ),
            agentNames: Array.isArray(raw.crew.highlightRoom.agentNames)
              ? raw.crew.highlightRoom.agentNames.filter(
                  (name) => typeof name === "string",
                )
              : [],
          }
        : undefined,
      archetype: {
        id: archetypeId,
        scoreAxes: {
          nightOwl,
          localPurity,
          crewBreadth,
          autonomyDensity,
        },
      },
    },
    localAutonomy: {
      localRuns: Math.max(
        0,
        Math.round(finiteNum(raw?.localAutonomy?.localRuns, 0)),
      ),
      cloudRuns: Math.max(
        0,
        Math.round(finiteNum(raw?.localAutonomy?.cloudRuns, 0)),
      ),
      localRatio: clamp01(finiteNum(raw?.localAutonomy?.localRatio, 0)),
      topModels: Array.isArray(raw?.localAutonomy?.topModels)
        ? raw.localAutonomy.topModels.filter(isRecord).map((m) => ({
            name: String(m.name),
            provider: String(m.provider),
            isLocal: Boolean(m.isLocal),
            count: Math.max(0, Math.round(finiteNum(m.count, 0))),
            tokens: Math.max(0, Math.round(finiteNum(m.tokens, 0))),
          }))
        : [],
      automationsExecuted: Math.max(
        0,
        Math.round(finiteNum(raw?.localAutonomy?.automationsExecuted, 0)),
      ),
      automationsSucceeded: Math.max(
        0,
        Math.round(finiteNum(raw?.localAutonomy?.automationsSucceeded, 0)),
      ),
      automationSuccessRate:
        typeof raw?.localAutonomy?.automationSuccessRate === "number" &&
        Number.isFinite(raw.localAutonomy.automationSuccessRate)
          ? clamp01(raw.localAutonomy.automationSuccessRate)
          : null,
      topAutomations: Array.isArray(raw?.localAutonomy?.topAutomations)
        ? raw.localAutonomy.topAutomations.filter(isRecord).map((auto) => ({
            id: String(auto.id),
            name: String(auto.name),
            count: Math.max(0, Math.round(finiteNum(auto.count, 0))),
          }))
        : [],
      knowledgeGrowth: {
        memoriesAdded: Math.max(
          0,
          Math.round(
            finiteNum(raw?.localAutonomy?.knowledgeGrowth?.memoriesAdded, 0),
          ),
        ),
        rulesAdded: Math.max(
          0,
          Math.round(
            finiteNum(raw?.localAutonomy?.knowledgeGrowth?.rulesAdded, 0),
          ),
        ),
        docsCreated: Math.max(
          0,
          Math.round(
            finiteNum(raw?.localAutonomy?.knowledgeGrowth?.docsCreated, 0),
          ),
        ),
        livePanelsCreated: Math.max(
          0,
          Math.round(
            finiteNum(
              raw?.localAutonomy?.knowledgeGrowth?.livePanelsCreated,
              0,
            ),
          ),
        ),
      },
      enabledSkillsCount: Math.max(
        0,
        Math.round(finiteNum(raw?.localAutonomy?.enabledSkillsCount, 0)),
      ),
      channelsUsed: Array.isArray(raw?.localAutonomy?.channelsUsed)
        ? raw.localAutonomy.channelsUsed.filter(isRecord).map((ch) => ({
            id: String(ch.id),
            label: String(ch.label),
            active: Boolean(ch.active),
          }))
        : [],
    },
    fingerprint: {
      nightOwl,
      localPurity,
      crewBreadth,
      autonomyDensity,
      seed: finiteNum(raw?.fingerprint?.seed, 1.37),
      recommendedPalette,
    },
    story: normalizeStoryData(raw?.story),
  };
}

function parseModelFamily(raw: unknown): WrappedModelFamily {
  if (
    raw === "local" ||
    raw === "claude" ||
    raw === "openai" ||
    raw === "gemini" ||
    raw === "other"
  ) {
    return raw;
  }
  return "other";
}

function parseDeviceKind(raw: unknown): WrappedDeviceKind {
  if (
    raw === "laptop" ||
    raw === "desktop" ||
    raw === "server" ||
    raw === "mobile"
  ) {
    return raw;
  }
  return "laptop";
}

function normalizeStoryData(
  raw: WrappedStoryData | null | undefined,
): WrappedStoryData {
  const dailyActivity = Array.isArray(raw?.dailyActivity)
    ? raw.dailyActivity
        .filter(isRecord)
        .filter((d) => typeof d.day === "string" && d.day.length >= 10)
        .map((d) => ({
          day: String(d.day),
          totalEvents: Math.max(0, Math.round(finiteNum(d.totalEvents, 0))),
          userMessages: Math.max(0, Math.round(finiteNum(d.userMessages, 0))),
          agentEvents: Math.max(0, Math.round(finiteNum(d.agentEvents, 0))),
        }))
    : [];

  const familyTimeline = Array.isArray(raw?.familyTimeline)
    ? raw.familyTimeline
        .filter(isRecord)
        .filter((b) => typeof b.start === "string" && b.start.length > 0)
        .map((b) => ({
          start: String(b.start),
          totalRuns: Math.max(0, Math.round(finiteNum(b.totalRuns, 0))),
          local: clamp01(finiteNum(b.local, 0)),
          claude: clamp01(finiteNum(b.claude, 0)),
          openai: clamp01(finiteNum(b.openai, 0)),
          gemini: clamp01(finiteNum(b.gemini, 0)),
          other: clamp01(finiteNum(b.other, 0)),
        }))
    : [];

  const mainModelDays = Array.isArray(raw?.mainModelDays)
    ? raw.mainModelDays
        .filter(isRecord)
        .filter(
          (d) =>
            typeof d.day === "string" &&
            d.day.length >= 10 &&
            typeof d.model === "string" &&
            d.model.length > 0,
        )
        .map((d) => ({
          day: String(d.day),
          model: String(d.model),
          family: parseModelFamily(d.family),
        }))
    : [];

  const mainModelRanking = Array.isArray(raw?.mainModelRanking)
    ? raw.mainModelRanking
        .filter(isRecord)
        .filter((r) => typeof r.model === "string" && r.model.length > 0)
        .map((r) => ({
          model: String(r.model),
          family: parseModelFamily(r.family),
          isLocal: Boolean(r.isLocal),
          days: Math.max(0, Math.round(finiteNum(r.days, 0))),
          runs: Math.max(0, Math.round(finiteNum(r.runs, 0))),
          tokens: Math.max(0, Math.round(finiteNum(r.tokens, 0))),
        }))
    : [];

  const devices = Array.isArray(raw?.devices)
    ? raw.devices
        .filter(isRecord)
        .filter((d) => typeof d.label === "string" && d.label.length > 0)
        .map((d) => ({
          id: String(d.id || d.label),
          label: String(d.label),
          kind: parseDeviceKind(d.kind),
          status: String(d.status || "offline"),
        }))
    : [];

  const agentFlows = Array.isArray(raw?.agentFlows)
    ? raw.agentFlows
        .filter(isRecord)
        .filter(
          (f) =>
            typeof f.fromName === "string" &&
            typeof f.toName === "string" &&
            f.fromName.length > 0 &&
            f.toName.length > 0,
        )
        .map((f) => ({
          fromName: String(f.fromName),
          toName: String(f.toName),
          count: Math.max(0, Math.round(finiteNum(f.count, 0))),
        }))
    : [];

  const highlightRoomDaily = Array.isArray(raw?.highlightRoomDaily)
    ? raw.highlightRoomDaily
        .filter(isRecord)
        .filter((d) => typeof d.day === "string" && d.day.length >= 10)
        .map((d) => ({
          day: String(d.day),
          count: Math.max(0, Math.round(finiteNum(d.count, 0))),
        }))
    : [];

  const peakWorkday =
    raw?.peakWorkday &&
    typeof raw.peakWorkday.day === "string" &&
    raw.peakWorkday.day.length >= 10
      ? {
          day: String(raw.peakWorkday.day),
          agentHours: Math.max(0, finiteNum(raw.peakWorkday.agentHours, 0)),
          totalEvents: Math.max(
            0,
            Math.round(finiteNum(raw.peakWorkday.totalEvents, 0)),
          ),
          segments: Array.isArray(raw.peakWorkday.segments)
            ? raw.peakWorkday.segments.filter(isRecord).map((seg) => ({
                label: String(seg.label || "Agent"),
                hours: Math.max(0, finiteNum(seg.hours, 0)),
                count: Math.max(0, Math.round(finiteNum(seg.count, 0))),
              }))
            : [],
        }
      : undefined;

  return {
    dailyActivity,
    familyTimeline,
    mainModelDays,
    mainModelRanking,
    devices,
    agentFlows,
    highlightRoomDaily,
    peakWorkday,
    totalTokens: Math.max(0, Math.round(finiteNum(raw?.totalTokens, 0))),
    estimatedCostUsd: Math.max(0, finiteNum(raw?.estimatedCostUsd, 0)),
  };
}

/**
 * Curated sample dataset used ONLY when the user explicitly toggles Sample Preview Mode
 * inside the Privacy & Display popover or clicks "Preview Sample" on a sparse workspace.
 */
export function buildSampleWrappedSummary(
  year: number = new Date().getFullYear(),
  period: WrappedPeriod = "year",
): WrappedSummary {
  const is30d = period === "30d";
  const scale = is30d ? 0.14 : 1;
  const scaled = (n: number) => Math.max(1, Math.round(n * scale));

  const timelineLabels = is30d
    ? Array.from({ length: 30 }, (_, idx) => {
        const d = new Date(year, 11, 16);
        d.setDate(d.getDate() - (29 - idx));
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        return `${mm}-${dd}`;
      })
    : ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];

  const timelineCounts = is30d
    ? [
        8, 12, 15, 9, 18, 22, 19, 14, 11, 25, 29, 24, 17, 21, 32, 38, 28, 19,
        24, 41, 35, 26, 22, 31, 44, 52, 39, 28, 34, 30,
      ]
    : [42, 58, 76, 89, 108, 134, 118, 152, 168, 214, 296, 248];

  return {
    meta: {
      period,
      year,
      availableYears: [Math.max(2024, year - 1), year],
      generatedAt: new Date().toISOString(),
      installedAt: `${year}-01-14T08:00:00Z`,
      daysSinceInstall: 336,
      activeDays: is30d ? 27 : 284,
      longestStreakDays: is30d ? 18 : 41,
      isSparse: false,
      totalEvents: scaled(4820),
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
      totalMessages: scaled(3142),
      totalUserMessages: scaled(1288),
      totalAgentRuns: scaled(1126),
      hourlyActivity: [
        52, 64, 38, 18, 8, 5, 11, 22, 34, 46, 51, 48, 36, 44, 53, 56, 49, 41,
        33, 39, 48, 58, 62, 59,
      ],
      peakHour: 1,
      peakWeekday: 0, // Sunday
      afterHoursAutonomyCount: scaled(418),
      afterHoursAutonomyRatio: 0.371,
      topActions: [
        {
          id: "agent_replies",
          label: "Agent Replies",
          category: "crew",
          count: scaled(1854),
        },
        {
          id: "automations",
          label: "Automations",
          category: "automation",
          count: scaled(386),
        },
        {
          id: "work_items",
          label: "Tasks",
          category: "task",
          count: scaled(194),
        },
        {
          id: "documents",
          label: "Documents",
          category: "knowledge",
          count: scaled(128),
        },
        {
          id: "memories",
          label: "Memory Updates",
          category: "knowledge",
          count: scaled(94),
        },
      ],
    },
    crew: {
      activeAgentsCount: 5,
      totalCollaborations: scaled(2980),
      directVsDelegated: {
        direct: scaled(1620),
        delegated: scaled(1360),
      },
      topAgents: [
        {
          id: "sample_another_me",
          name: "Another Me",
          role: "anotherme",
          count: scaled(1240),
        },
        {
          id: "sample_architect",
          name: "System Architect",
          role: "general",
          count: scaled(642),
        },
        {
          id: "sample_reviewer",
          name: "Deep Reviewer",
          role: "general",
          count: scaled(488),
        },
        {
          id: "sample_research",
          name: "Research Scout",
          role: "general",
          count: scaled(346),
        },
        {
          id: "sample_brief",
          name: "Morning Editor",
          role: "general",
          count: scaled(264),
        },
      ],
      topPair: {
        agentA: "Another Me",
        agentB: "System Architect",
        count: scaled(148),
      },
      timelineLabels,
      timelineCounts,
      peakTimelineIndex: is30d ? 25 : 10,
      highlightRoom: {
        id: "",
        title: "Architecture & Release Council",
        messageCount: scaled(462),
        agentNames: ["Another Me", "System Architect", "Deep Reviewer"],
      },
      archetype: {
        id: "night_architect",
        scoreAxes: {
          nightOwl: 0.78,
          localPurity: 0.74,
          crewBreadth: 0.83,
          autonomyDensity: 0.56,
        },
      },
    },
    localAutonomy: {
      localRuns: scaled(834),
      cloudRuns: scaled(292),
      localRatio: 0.741,
      topModels: [
        {
          name: "omlx/qwen3-32b-4bit",
          provider: "omlx",
          isLocal: true,
          count: scaled(542),
          tokens: scaled(1840000),
        },
        {
          name: "mlx/gemma-3-27b",
          provider: "mlx",
          isLocal: true,
          count: scaled(292),
          tokens: scaled(920000),
        },
        {
          name: "claude-sonnet-4",
          provider: "anthropic",
          isLocal: false,
          count: scaled(184),
          tokens: scaled(640000),
        },
        {
          name: "gpt-5.3-codex",
          provider: "openai",
          isLocal: false,
          count: scaled(108),
          tokens: scaled(410000),
        },
      ],
      automationsExecuted: scaled(386),
      automationsSucceeded: scaled(371),
      automationSuccessRate: 0.961,
      topAutomations: [
        {
          id: "sample_auto_1",
          name: "Morning Signal Digest",
          count: scaled(162),
        },
        {
          id: "sample_auto_2",
          name: "Overnight Quality Sweep",
          count: scaled(128),
        },
        {
          id: "sample_auto_3",
          name: "Weekly Memory Consolidation",
          count: scaled(52),
        },
      ],
      knowledgeGrowth: {
        memoriesAdded: scaled(94),
        rulesAdded: scaled(24),
        docsCreated: scaled(128),
        livePanelsCreated: scaled(19),
      },
      enabledSkillsCount: 11,
      channelsUsed: [
        { id: "desktop_web", label: "LingerX", active: true },
        { id: "mobile_app", label: "Mobile App", active: true },
        { id: "telegram", label: "Telegram", active: true },
        { id: "wechat", label: "WeChat", active: true },
      ],
    },
    fingerprint: {
      nightOwl: 0.78,
      localPurity: 0.74,
      crewBreadth: 0.83,
      autonomyDensity: 0.56,
      seed: 2.74,
      recommendedPalette: "crimson",
    },
    story: buildSampleStoryData(year, period, scaled),
  };
}

function buildSampleStoryData(
  year: number,
  period: WrappedPeriod,
  scaled: (n: number) => number,
): WrappedStoryData {
  const is30d = period === "30d";
  const spanDays = is30d ? 30 : 284;
  const baseDate = is30d ? Date.UTC(year, 10, 17) : Date.UTC(year, 0, 14);
  const dailyActivity: WrappedStoryData["dailyActivity"] = [];
  const mainModelDays: WrappedStoryData["mainModelDays"] = [];
  const sampleModels: ReadonlyArray<{
    readonly model: string;
    readonly family: WrappedModelFamily;
  }> = [
    { model: "omlx/qwen3-32b-4bit", family: "local" },
    { model: "claude-sonnet-4", family: "claude" },
    { model: "mlx/gemma-3-27b", family: "local" },
    { model: "gpt-5.3-codex", family: "openai" },
  ];

  for (let i = 0; i < spanDays; i++) {
    const offset = is30d ? i : Math.floor((i * 336) / spanDays);
    const iso = new Date(baseDate + offset * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const wave = ((i * 37 + 13) % 29) + 6;
    const growth = 1 + (i / spanDays) * 0.85;
    const isPeak = i === Math.floor(spanDays * 0.82);
    const totalEvents = isPeak
      ? scaled(188)
      : Math.max(3, Math.round(wave * growth));
    const userMessages = Math.max(1, Math.round(totalEvents * 0.42));
    dailyActivity.push({
      day: iso,
      totalEvents,
      userMessages,
      agentEvents: Math.max(1, totalEvents - userMessages),
    });
    const mIdx = is30d
      ? i % 5 === 0
        ? 1
        : i % 7 === 0
          ? 2
          : 0
      : i > 60 && i < 105
        ? i % 3 === 0
          ? 0
          : 1
        : i > 170 && i < 205
          ? i % 2 === 0
            ? 3
            : 0
          : i % 4 === 0
            ? 2
            : 0;
    const pick = sampleModels[mIdx]!;
    mainModelDays.push({ day: iso, model: pick.model, family: pick.family });
  }

  const peakDay =
    dailyActivity[Math.floor(spanDays * 0.82)]?.day ?? `${year}-11-18`;
  const highlightRoomDaily: WrappedStoryData["highlightRoomDaily"] = [];
  const hrCount = is30d ? 10 : 28;
  for (let i = 0; i < hrCount; i++) {
    const iso = new Date(
      Date.UTC(year, is30d ? 10 : 6, 18) + i * (is30d ? 2 : 5) * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    highlightRoomDaily.push({ day: iso, count: 6 + ((i * 5) % 16) });
  }

  const familyTimeline: WrappedStoryData["familyTimeline"] = is30d
    ? [
        {
          start: `${year}-11-18`,
          totalRuns: 24,
          local: 0.72,
          claude: 0.2,
          openai: 0.08,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-11-25`,
          totalRuns: 31,
          local: 0.44,
          claude: 0.46,
          openai: 0.1,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-12-02`,
          totalRuns: 38,
          local: 0.78,
          claude: 0.14,
          openai: 0.08,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-12-09`,
          totalRuns: 42,
          local: 0.81,
          claude: 0.12,
          openai: 0.07,
          gemini: 0,
          other: 0,
        },
      ]
    : [
        {
          start: `${year}-02`,
          totalRuns: 78,
          local: 0.64,
          claude: 0.26,
          openai: 0.1,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-04`,
          totalRuns: 112,
          local: 0.36,
          claude: 0.52,
          openai: 0.12,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-06`,
          totalRuns: 142,
          local: 0.76,
          claude: 0.16,
          openai: 0.08,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-08`,
          totalRuns: 164,
          local: 0.72,
          claude: 0.18,
          openai: 0.1,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-09`,
          totalRuns: 186,
          local: 0.38,
          claude: 0.2,
          openai: 0.42,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-10`,
          totalRuns: 214,
          local: 0.74,
          claude: 0.16,
          openai: 0.1,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-11`,
          totalRuns: 256,
          local: 0.8,
          claude: 0.13,
          openai: 0.07,
          gemini: 0,
          other: 0,
        },
        {
          start: `${year}-12`,
          totalRuns: 192,
          local: 0.82,
          claude: 0.12,
          openai: 0.06,
          gemini: 0,
          other: 0,
        },
      ];

  return {
    dailyActivity,
    familyTimeline,
    mainModelDays,
    mainModelRanking: [
      {
        model: "omlx/qwen3-32b-4bit",
        family: "local",
        isLocal: true,
        days: scaled(148),
        runs: scaled(542),
        tokens: scaled(1840000),
      },
      {
        model: "mlx/gemma-3-27b",
        family: "local",
        isLocal: true,
        days: scaled(58),
        runs: scaled(292),
        tokens: scaled(920000),
      },
      {
        model: "claude-sonnet-4",
        family: "claude",
        isLocal: false,
        days: scaled(52),
        runs: scaled(184),
        tokens: scaled(640000),
      },
      {
        model: "gpt-5.3-codex",
        family: "openai",
        isLocal: false,
        days: scaled(26),
        runs: scaled(108),
        tokens: scaled(410000),
      },
    ],
    devices: [
      {
        id: "sample_studio",
        label: "Mac Studio",
        kind: "desktop",
        status: "online",
      },
      {
        id: "sample_laptop",
        label: "MacBook Pro",
        kind: "laptop",
        status: "online",
      },
      {
        id: "sample_mobile",
        label: "Mobile App",
        kind: "mobile",
        status: "online",
      },
    ],
    agentFlows: [
      {
        fromName: "Another Me",
        toName: "System Architect",
        count: scaled(148),
      },
      { fromName: "Another Me", toName: "Deep Reviewer", count: scaled(112) },
      { fromName: "Another Me", toName: "Research Scout", count: scaled(84) },
      {
        fromName: "System Architect",
        toName: "Deep Reviewer",
        count: scaled(56),
      },
      { fromName: "Another Me", toName: "Morning Editor", count: scaled(44) },
    ],
    highlightRoomDaily,
    peakWorkday: {
      day: peakDay,
      agentHours: is30d ? 18.6 : 36.4,
      totalEvents: scaled(188),
      segments: [
        {
          label: "Architecture & Release Council",
          hours: is30d ? 7.4 : 14.2,
          count: scaled(68),
        },
        {
          label: "Morning Signal Digest",
          hours: is30d ? 4.8 : 9.6,
          count: scaled(46),
        },
        {
          label: "Overnight Quality Sweep",
          hours: is30d ? 3.8 : 7.4,
          count: scaled(38),
        },
        {
          label: "Weekly Memory Consolidation",
          hours: is30d ? 2.6 : 5.2,
          count: scaled(24),
        },
      ],
    },
    totalTokens: scaled(3810000),
    estimatedCostUsd: is30d ? 24.5 : 142.8,
  };
}

/**
 * Deterministically maps the user's 4-axis fingerprint + selected spectral tint
 * into WebGL fluted shader uniforms so every user's wallpaper reflects their real usage.
 */
export function deriveWallpaperShaderConfig(
  fingerprint: WrappedFingerprint,
  paletteId: WrappedPaletteId,
): FlutedShaderConfig {
  const base = PALETTE_BASE_SHADERS[paletteId] ?? PALETTE_BASE_SHADERS.crimson;
  const night = clamp01(fingerprint.nightOwl);
  const local = clamp01(fingerprint.localPurity);
  const crew = clamp01(fingerprint.crewBreadth);
  const autonomy = clamp01(fingerprint.autonomyDensity);

  return {
    colorA: [...base.colorA],
    colorB: [...base.colorB],
    accent: [...base.accent],
    // Crew breadth modulates flute rib density (3.2 .. 5.6)
    ribs: Number((3.2 + crew * 2.4).toFixed(2)),
    // Autonomy density widens the grazing metallic spotlight (0.40 .. 0.66)
    spotlight: Number((0.4 + autonomy * 0.26).toFixed(2)),
    // Night owl deepens dramatic obsidian chiaroscuro vignette (0.72 .. 0.96)
    chiaroscuro: Number((0.72 + night * 0.24).toFixed(2)),
    // Local purity sharpens anodized micro-grain texture (0.64 .. 0.84)
    grain: Number((0.64 + local * 0.2).toFixed(2)),
    seed: Number((fingerprint.seed || 1.37).toFixed(3)),
    brightness: base.brightness,
    focusOffset: [
      Number((0.12 + (local - 0.5) * 0.14).toFixed(3)),
      Number((0.06 + (night - 0.5) * 0.12).toFixed(3)),
    ],
  };
}

export function formatHourLabel(hour: number, locale: string): string {
  const clamped = Math.min(23, Math.max(0, Math.round(hour)));
  if (locale.startsWith("zh")) {
    return `${String(clamped).padStart(2, "0")}:00`;
  }
  const suffix = clamped >= 12 ? "PM" : "AM";
  const h12 = clamped % 12 === 0 ? 12 : clamped % 12;
  return `${h12} ${suffix}`;
}

export function formatInstalledDate(
  iso: string | undefined,
  locale: string,
): { readonly primary: string; readonly secondary: string } | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  if (locale.startsWith("zh")) {
    return {
      primary: `${date.getFullYear()}`,
      secondary: `${date.getMonth() + 1}.${date.getDate()}`,
    };
  }
  const month = new Intl.DateTimeFormat("en-US", { month: "short" }).format(
    date,
  );
  return {
    primary: `${month} ${date.getDate()},`,
    secondary: String(date.getFullYear()),
  };
}

export function formatTimelineLabel(
  raw: string,
  period: WrappedPeriod,
  locale: string,
): string {
  if (period === "30d") return raw;
  const idx = Number.parseInt(raw, 10) - 1;
  if (!Number.isFinite(idx) || idx < 0 || idx > 11) return raw;
  const date = new Date(Date.UTC(2026, idx, 15));
  return new Intl.DateTimeFormat(locale.startsWith("zh") ? "zh-CN" : "en-US", {
    month: "short",
    timeZone: "UTC",
  }).format(date);
}

export function computeDailyPace(
  totalEvents: number,
  activeDays: number,
): string {
  if (activeDays <= 0 || totalEvents <= 0) return "0.0";
  return (totalEvents / activeDays).toFixed(1);
}

export function hasSummaryActivity(summary: WrappedSummary): boolean {
  return summary.rhythm.hourlyActivity.some((value) => value > 0);
}

export function formatInstalledDisplayText(
  summary: WrappedSummary,
  locale: string,
  privacy: boolean,
  unknownLabel: string,
  redactedDate = "•••• ••",
): string {
  if (privacy) return redactedDate;
  const installed = formatInstalledDate(
    summary.meta.installedAt ?? undefined,
    locale,
  );
  if (!installed) return unknownLabel;
  return `${installed.primary} ${installed.secondary}`;
}

export function formatPeakHourDisplay(
  summary: WrappedSummary,
  locale: string,
  privacy: boolean,
): string {
  if (!hasSummaryActivity(summary)) return "—";
  if (privacy) return "••";
  return formatHourLabel(summary.rhythm.peakHour, locale);
}

export function formatPeakWeekdayDisplay(
  summary: WrappedSummary,
  weekdayText: string,
  privacy: boolean,
): string {
  if (!hasSummaryActivity(summary)) return "—";
  if (privacy) return "•••";
  return weekdayText;
}

export function formatLocalPurityDisplay(
  summary: WrappedSummary,
  privacy: boolean,
): string {
  if (!summary.meta.coverage.hasModelUsage) return "—";
  if (privacy) return "••%";
  return `${Math.round(summary.localAutonomy.localRatio * 100)}%`;
}

export function formatPeriodPillText(
  period: WrappedPeriod,
  year: number,
  period30dLabel: string,
): string {
  return period === "30d" ? period30dLabel : String(year);
}

export function redactText(
  value: string,
  privacy: boolean,
  fallback = "•••",
): string {
  return privacy ? fallback : value;
}

export function weekdayLetters(
  weekday: number,
): readonly [string, string, string] {
  const table: readonly (readonly [string, string, string])[] = [
    ["S", "U", "N"],
    ["M", "O", "N"],
    ["T", "U", "E"],
    ["W", "E", "D"],
    ["T", "H", "U"],
    ["F", "R", "I"],
    ["S", "A", "T"],
  ];
  return table[weekday] ?? table[0]!;
}
