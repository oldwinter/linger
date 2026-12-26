import type {
  WrappedDeviceKind,
  WrappedModelFamily,
  WrappedPeriod,
  WrappedSummary,
} from "../wrapped-model";

export const MODEL_FAMILIES: readonly WrappedModelFamily[] = [
  "local",
  "claude",
  "openai",
  "gemini",
  "other",
] as const;

export interface ModelFamilyStyle {
  readonly id: WrappedModelFamily;
  readonly dark: string;
  readonly light: string;
}

const FAMILY_STYLES: Readonly<Record<WrappedModelFamily, ModelFamilyStyle>> = {
  local: { id: "local", dark: "#34D399", light: "#059669" },
  claude: { id: "claude", dark: "#F08A5D", light: "#D2582B" },
  openai: { id: "openai", dark: "#F4EFE6", light: "#10142A" },
  gemini: { id: "gemini", dark: "#6EA0FF", light: "#2F5BFF" },
  other: { id: "other", dark: "#C4B5FD", light: "#6D28D9" },
};

export function familyColor(family: WrappedModelFamily, dark: boolean): string {
  return FAMILY_STYLES[family][dark ? "dark" : "light"];
}

export function classifyModelFamilyFallback(
  provider: string,
  model: string,
  isLocal: boolean,
): WrappedModelFamily {
  if (isLocal) return "local";
  const p = provider.toLowerCase();
  const m = model.toLowerCase();
  if (
    m.includes("claude") ||
    m.includes("opus") ||
    m.includes("sonnet") ||
    m.includes("haiku") ||
    p === "anthropic" ||
    p === "claude"
  ) {
    return "claude";
  }
  if (
    m.includes("gemini") ||
    p === "google" ||
    p === "gemini" ||
    p === "antigravity"
  ) {
    return "gemini";
  }
  if (
    m.includes("gpt") ||
    m.includes("codex") ||
    p === "openai" ||
    p === "codex"
  ) {
    return "openai";
  }
  return "other";
}

function formatModelToken(tok: string, isFirst = false): string {
  const lower = tok.toLowerCase();
  if (lower === "gpt") return "GPT";
  if (lower === "claude") return "Claude";
  if (lower === "gemini") return "Gemini";
  if (lower === "deepseek") return "DeepSeek";
  if (lower === "codex") return "Codex";
  if (lower === "sonnet") return "Sonnet";
  if (lower === "opus") return "Opus";
  if (lower === "haiku") return "Haiku";
  if (lower === "pro") return "Pro";
  if (lower === "flash") return "Flash";
  if (lower === "mini") return "Mini";
  if (lower === "nano") return "Nano";
  if (lower === "turbo") return "Turbo";
  if (lower === "lite") return "Lite";
  if (lower === "instruct") return "Instruct";
  if (lower === "thinking") return "Thinking";
  if (/^\d+(?:\.\d+)?[bm]$/i.test(tok)) return tok.toUpperCase();
  if (/^[rv]\d+(?:\.\d+)?$/i.test(tok)) return tok.toUpperCase();
  if (/^o\d+(?:\.\d+)?$/i.test(tok)) return lower;
  if (/^qwen\d*$/i.test(tok)) return `Qwen${tok.slice(4)}`;
  if (/^gemma\d*$/i.test(tok)) return `Gemma${tok.slice(5)}`;
  if (/^llama\d*$/i.test(tok)) return `Llama${tok.slice(5)}`;
  if (/^mistral\d*$/i.test(tok)) return `Mistral${tok.slice(7)}`;
  if (/^\d/.test(tok)) return tok;
  if (isFirst || /^[a-z]+$/.test(tok)) {
    return `${tok[0]!.toUpperCase()}${tok.slice(1)}`;
  }
  return tok;
}

export function shortModelDisplayName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const slashIdx = trimmed.lastIndexOf("/");
  const base = (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed)
    .replace(/-(?:4bit|8bit|fp8|fp16|bf16|q\d(?:_[a-z0-9]+)*|gguf|mlx)$/i, "")
    .replace(/\b(sonnet|opus|haiku)-(\d+)-(\d+)(?!\d)/i, "$1-$2.$3")
    .trim();

  const tokens = base.split(/[-_]+/).filter(Boolean);
  if (tokens.length === 0) return base;

  if (tokens[0]!.toLowerCase() === "gpt" && tokens.length >= 2) {
    const rest = tokens
      .slice(2)
      .map((tok) => formatModelToken(tok))
      .join(" ");
    return rest ? `GPT-${tokens[1]} ${rest}` : `GPT-${tokens[1]}`;
  }

  return tokens.map((tok, idx) => formatModelToken(tok, idx === 0)).join(" ");
}

export type HorizonSlideId =
  | "start"
  | "families"
  | "mainModel"
  | "volume"
  | "hardware"
  | "crewFlow"
  | "hours"
  | "pace"
  | "ratioDots"
  | "nightWatch"
  | "longestThread"
  | "workday"
  | "title"
  | "finale";

export interface SlideLook {
  readonly id: HorizonSlideId;
  readonly dur: number;
  readonly bg: string;
  readonly ink: string;
  readonly dim: string;
  readonly accent: string;
  readonly dark: boolean;
}

export const HORIZON_LOOKS: Readonly<Record<HorizonSlideId, SlideLook>> = {
  start: {
    id: "start",
    dur: 7000,
    bg: "#F3F0E8",
    ink: "#0E1015",
    dim: "rgba(14,16,21,.66)",
    accent: "#153CC6",
    dark: false,
  },
  families: {
    id: "families",
    dur: 8000,
    bg: "#0F1117",
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,.7)",
    accent: "#34D399",
    dark: true,
  },
  mainModel: {
    id: "mainModel",
    dur: 8000,
    bg: "#E4E9F7",
    ink: "#10142A",
    dim: "rgba(16,20,42,.68)",
    accent: "#B4461F",
    dark: false,
  },
  volume: {
    id: "volume",
    dur: 8500,
    bg: "#082A20",
    ink: "#F7F3E8",
    dim: "rgba(247,243,232,.72)",
    accent: "#6EE7B7",
    dark: true,
  },
  hardware: {
    id: "hardware",
    dur: 8500,
    bg: "#FFD02E",
    ink: "#1A1300",
    dim: "rgba(26,19,0,.74)",
    accent: "#1B33D1",
    dark: false,
  },
  crewFlow: {
    id: "crewFlow",
    dur: 8500,
    bg: "#04392C",
    ink: "#F6F1E1",
    dim: "rgba(246,241,225,.76)",
    accent: "#7CF3C2",
    dark: true,
  },
  hours: {
    id: "hours",
    dur: 8000,
    bg: "#FFF3E2",
    ink: "#191412",
    dim: "rgba(25,20,18,.68)",
    accent: "#C2410C",
    dark: false,
  },
  pace: {
    id: "pace",
    dur: 7500,
    bg: "#B81D0C",
    ink: "#FFF6EC",
    dim: "rgba(255,246,236,.84)",
    accent: "#FFD9A0",
    dark: true,
  },
  ratioDots: {
    id: "ratioDots",
    dur: 8000,
    bg: "#2B1166",
    ink: "#F7F2FF",
    dim: "rgba(247,242,255,.76)",
    accent: "#F5C2FF",
    dark: true,
  },
  nightWatch: {
    id: "nightWatch",
    dur: 8500,
    bg: "#BDF5D6",
    ink: "#06281D",
    dim: "rgba(6,40,29,.76)",
    accent: "#0A7A52",
    dark: false,
  },
  longestThread: {
    id: "longestThread",
    dur: 8000,
    bg: "#F2541B",
    ink: "#2A0B02",
    dim: "rgba(42,11,2,.8)",
    accent: "#FFF3E2",
    dark: false,
  },
  workday: {
    id: "workday",
    dur: 8500,
    bg: "#FFB8DA",
    ink: "#2B0A1E",
    dim: "rgba(43,10,30,.74)",
    accent: "#C4005F",
    dark: false,
  },
  title: {
    id: "title",
    dur: 8000,
    bg: "#3D1BA8",
    ink: "#F6F1FF",
    dim: "rgba(246,241,255,.8)",
    accent: "#DDFB4B",
    dark: true,
  },
  finale: {
    id: "finale",
    dur: 5000,
    bg: "#D5C4FF",
    ink: "#1C1036",
    dim: "rgba(28,16,54,.72)",
    accent: "#3B1A9E",
    dark: false,
  },
};

export interface StoryDailyPoint {
  readonly day: string;
  readonly count: number;
}

export interface StoryFamilyBucket {
  readonly start: string;
  readonly totalRuns: number;
  readonly shares: Readonly<Record<WrappedModelFamily, number>>;
}

export interface StoryFamilySummary {
  readonly buckets: readonly StoryFamilyBucket[];
  readonly first: WrappedModelFamily;
  readonly leaders: readonly WrappedModelFamily[];
  readonly switches: number;
  readonly shownFamilies: readonly WrappedModelFamily[];
}

export interface StoryMainModelSummary {
  readonly days: ReadonlyArray<{
    readonly day: string;
    readonly model: string;
    readonly family: WrappedModelFamily;
  }>;
  readonly ranking: ReadonlyArray<{
    readonly model: string;
    readonly family: WrappedModelFamily;
    readonly isLocal: boolean;
    readonly days: number;
    readonly runs: number;
    readonly tokens: number;
  }>;
  readonly hasDailyGantt: boolean;
}

export interface StoryVolumeColumn {
  readonly key: string;
  readonly label: string;
  readonly family: WrappedModelFamily | null;
  readonly value: number;
  readonly share: number;
  readonly isLocal: boolean;
}

export interface StoryVolumeSummary {
  readonly mode: "tokens" | "runs";
  readonly total: number;
  readonly columns: readonly StoryVolumeColumn[];
}

export interface StoryDeviceItem {
  readonly id: string;
  readonly label: string;
  readonly kind: WrappedDeviceKind;
  readonly status: string;
  readonly lit: number;
  readonly scale: number;
}

export interface StoryAgentFlowItem {
  readonly fromName: string;
  readonly toName: string;
  readonly count: number;
}

export interface StoryHoursSummary {
  readonly hourly: readonly number[];
  readonly busiest: number;
  readonly quiet: { readonly from: number; readonly length: number } | null;
}

export interface StoryPaceBar {
  readonly start: string;
  readonly value: number;
}

export interface StoryPaceSummary {
  readonly bars: readonly StoryPaceBar[];
  readonly peak: number;
  readonly latest: number;
  readonly changedFrom: number | null;
}

export interface StoryRatioDotsSummary {
  readonly kind: "local" | "automation" | "active";
  readonly percent: number;
  readonly numerator: number;
  readonly denominator: number;
}

export interface StoryThreadSummary {
  readonly title: string;
  readonly totalMessages: number;
  readonly days: readonly StoryDailyPoint[];
  readonly hasExactDays: boolean;
}

export interface StoryWorkdaySummary {
  readonly day: string;
  readonly agentHours: number;
  readonly totalEvents: number;
  readonly segments: ReadonlyArray<{
    readonly label: string;
    readonly hours: number;
    readonly count: number;
  }>;
}

export interface HorizonStoryViewModel {
  readonly summary: WrappedSummary;
  readonly period: WrappedPeriod;
  readonly year: number;
  readonly daily: readonly StoryDailyPoint[];
  readonly isDailyExact: boolean;
  readonly since: string | null;
  readonly families: StoryFamilySummary | null;
  readonly mainModel: StoryMainModelSummary | null;
  readonly volume: StoryVolumeSummary | null;
  readonly devices: readonly StoryDeviceItem[];
  readonly agentFlows: readonly StoryAgentFlowItem[];
  readonly hours: StoryHoursSummary | null;
  readonly pace: StoryPaceSummary | null;
  readonly ratioDots: StoryRatioDotsSummary | null;
  readonly hasNightWatch: boolean;
  readonly longestThread: StoryThreadSummary | null;
  readonly workday: StoryWorkdaySummary | null;
  readonly slides: readonly HorizonSlideId[];
}

export function leadingFamilyOfShares(
  shares: Readonly<Record<WrappedModelFamily, number>>,
): WrappedModelFamily {
  return MODEL_FAMILIES.reduce((best, fam) =>
    shares[fam] > shares[best] ? fam : best,
  );
}

function buildFallbackDaily(
  summary: WrappedSummary,
): readonly StoryDailyPoint[] {
  const { timelineLabels, timelineCounts } = summary.crew;
  const year = summary.meta.year;
  const out: StoryDailyPoint[] = [];
  if (summary.meta.period === "30d") {
    for (let i = 0; i < timelineLabels.length; i++) {
      const count = timelineCounts[i] ?? 0;
      if (count <= 0) continue;
      const raw = timelineLabels[i] ?? "";
      const day = /^\d{2}-\d{2}$/.test(raw)
        ? `${year}-${raw}`
        : `${year}-12-01`;
      out.push({ day, count });
    }
    return out;
  }
  for (let i = 0; i < timelineLabels.length; i++) {
    const count = timelineCounts[i] ?? 0;
    if (count <= 0) continue;
    const month = String(i + 1).padStart(2, "0");
    out.push({ day: `${year}-${month}-15`, count });
  }
  return out;
}

function buildFamilySummary(
  summary: WrappedSummary,
): StoryFamilySummary | null {
  const raw = summary.story?.familyTimeline ?? [];
  const buckets: StoryFamilyBucket[] = raw
    .filter((b) => b.totalRuns > 0)
    .map((b) => {
      const sum = b.local + b.claude + b.openai + b.gemini + b.other;
      const norm = sum > 0 ? sum : 1;
      return {
        start: b.start,
        totalRuns: b.totalRuns,
        shares: {
          local: b.local / norm,
          claude: b.claude / norm,
          openai: b.openai / norm,
          gemini: b.gemini / norm,
          other: b.other / norm,
        },
      };
    });
  if (buckets.length < 2) return null;

  const led = buckets.map((b) => leadingFamilyOfShares(b.shares));
  let switches = 0;
  for (let i = 1; i < led.length; i++) {
    if (led[i] !== led[i - 1]) switches += 1;
  }
  const counts = new Map<WrappedModelFamily, number>();
  for (const fam of led) {
    counts.set(fam, (counts.get(fam) ?? 0) + 1);
  }
  const leaders = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([fam]) => fam);
  const shownFamilies = MODEL_FAMILIES.filter((fam) =>
    buckets.some((b) => b.shares[fam] >= 0.01),
  );
  if (leaders.length === 0 || shownFamilies.length === 0) return null;

  return {
    buckets,
    first: led[0]!,
    leaders,
    switches,
    shownFamilies,
  };
}

function buildMainModelSummary(
  summary: WrappedSummary,
): StoryMainModelSummary | null {
  const storyDays = summary.story?.mainModelDays ?? [];
  const storyRank = summary.story?.mainModelRanking ?? [];
  if (storyRank.length > 0) {
    return {
      days: storyDays,
      ranking: storyRank,
      hasDailyGantt: storyDays.length >= 2 && storyRank[0]!.days > 0,
    };
  }
  if (summary.localAutonomy.topModels.length > 0) {
    return {
      days: [],
      ranking: summary.localAutonomy.topModels.map((tm) => ({
        model: tm.name,
        family: classifyModelFamilyFallback(tm.provider, tm.name, tm.isLocal),
        isLocal: tm.isLocal,
        days: 0,
        runs: tm.count,
        tokens: tm.tokens,
      })),
      hasDailyGantt: false,
    };
  }
  return null;
}

function buildVolumeSummary(
  summary: WrappedSummary,
): StoryVolumeSummary | null {
  const topModels = summary.localAutonomy.topModels;
  if (!summary.meta.coverage.hasModelUsage || topModels.length === 0) {
    return null;
  }
  const totalTokens =
    summary.story?.totalTokens && summary.story.totalTokens > 0
      ? summary.story.totalTokens
      : topModels.reduce((acc, item) => acc + item.tokens, 0);
  const mode: "tokens" | "runs" = totalTokens > 0 ? "tokens" : "runs";
  const totalRuns =
    summary.localAutonomy.localRuns + summary.localAutonomy.cloudRuns;
  const total =
    mode === "tokens"
      ? totalTokens
      : Math.max(
          totalRuns,
          topModels.reduce((acc, item) => acc + item.count, 0),
        );
  if (total <= 0) return null;

  const sorted = [...topModels].sort((a, b) =>
    mode === "tokens" ? b.tokens - a.tokens : b.count - a.count,
  );
  const shown = sorted.slice(0, 3);
  const shownSum = shown.reduce(
    (acc, item) => acc + (mode === "tokens" ? item.tokens : item.count),
    0,
  );
  const rest = Math.max(0, total - shownSum);

  const columns: StoryVolumeColumn[] = shown.map((item) => {
    const val = mode === "tokens" ? item.tokens : item.count;
    return {
      key: `${item.provider}_${item.name}`,
      label: shortModelDisplayName(item.name),
      family: classifyModelFamilyFallback(
        item.provider,
        item.name,
        item.isLocal,
      ),
      value: val,
      share: val / total,
      isLocal: item.isLocal,
    };
  });
  if (rest > 0 && sorted.length > 3) {
    columns.push({
      key: "__rest__",
      label: "",
      family: null,
      value: rest,
      share: rest / total,
      isLocal: false,
    });
  }
  return { mode, total, columns };
}

function buildDevicesList(summary: WrappedSummary): readonly StoryDeviceItem[] {
  const rawDevices = summary.story?.devices ?? [];
  const lit = summary.meta.coverage.hasModelUsage
    ? summary.localAutonomy.localRatio
    : 0.85;
  if (rawDevices.length === 0) {
    return [];
  }
  return rawDevices.slice(0, 4).map((dev, index) => ({
    id: dev.id,
    label: dev.label,
    kind: dev.kind,
    status: dev.status,
    lit: dev.kind === "mobile" ? Math.max(0.35, lit * 0.72) : lit,
    scale: Math.max(0.62, 1 - index * 0.14),
  }));
}

function buildAgentFlows(
  summary: WrappedSummary,
): readonly StoryAgentFlowItem[] {
  const storyFlows = summary.story?.agentFlows ?? [];
  if (storyFlows.length > 0) {
    return storyFlows.filter((f) => f.count > 0).slice(0, 8);
  }
  const flows: StoryAgentFlowItem[] = [];
  if (summary.crew.topPair && summary.crew.topPair.count > 0) {
    flows.push({
      fromName: summary.crew.topPair.agentA,
      toName: summary.crew.topPair.agentB,
      count: summary.crew.topPair.count,
    });
  }
  const topAgents = summary.crew.topAgents;
  if (flows.length === 0 && topAgents.length >= 2) {
    const lead = topAgents[0]!;
    for (const peer of topAgents.slice(1, 5)) {
      if (peer.count > 0) {
        flows.push({
          fromName: lead.name,
          toName: peer.name,
          count: Math.max(1, Math.min(lead.count, peer.count)),
        });
      }
    }
  }
  return flows;
}

function buildHoursSummary(summary: WrappedSummary): StoryHoursSummary | null {
  const hourly = summary.rhythm.hourlyActivity;
  const total = hourly.reduce((acc, v) => acc + v, 0);
  if (total <= 0) return null;
  const quietBelow = total / 24 / 4;
  let quiet = { from: 0, length: 0 };
  for (let from = 0; from < 24; from++) {
    let length = 0;
    while (length < 24 && (hourly[(from + length) % 24] ?? 0) < quietBelow) {
      length += 1;
    }
    if (length > quiet.length) {
      quiet = { from, length };
    }
  }
  return {
    hourly,
    busiest: summary.rhythm.peakHour,
    quiet: quiet.length >= 3 && quiet.length < 24 ? quiet : null,
  };
}

function buildPaceSummary(
  summary: WrappedSummary,
  daily: readonly StoryDailyPoint[],
  isDailyExact: boolean,
): StoryPaceSummary | null {
  const bars: StoryPaceBar[] = [];
  if (isDailyExact && daily.length >= 6 && summary.meta.period === "year") {
    const byMonth = new Map<string, { sum: number; days: number }>();
    for (const point of daily) {
      const month = point.day.slice(0, 7);
      const cur = byMonth.get(month) ?? { sum: 0, days: 0 };
      cur.sum += point.count;
      cur.days += 1;
      byMonth.set(month, cur);
    }
    for (const [start, agg] of [...byMonth.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      bars.push({
        start,
        value: Math.max(1, Math.round(agg.sum / Math.max(1, agg.days))),
      });
    }
  } else {
    const { timelineLabels, timelineCounts } = summary.crew;
    for (let i = 0; i < timelineLabels.length; i++) {
      const count = timelineCounts[i] ?? 0;
      if (count <= 0) continue;
      const raw = timelineLabels[i] ?? "";
      const start =
        summary.meta.period === "year"
          ? `${summary.meta.year}-${raw.padStart(2, "0")}`
          : `${summary.meta.year}-${raw}`;
      bars.push({ start, value: count });
    }
  }

  if (bars.length < 3) return null;
  let peak = 0;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i]!.value > bars[peak]!.value) peak = i;
  }
  const latest = bars.length - 1;
  const firstVal = bars[0]!.value;
  const latestVal = bars[latest]!.value;
  const ratio = firstVal > 0 ? latestVal / firstVal : 1;
  const changed =
    bars.length >= 3 &&
    firstVal !== latestVal &&
    (ratio >= 1.35 || ratio <= 0.72);
  return {
    bars,
    peak,
    latest,
    changedFrom: changed ? 0 : null,
  };
}

function buildRatioDotsSummary(
  summary: WrappedSummary,
): StoryRatioDotsSummary | null {
  const totalModels =
    summary.localAutonomy.localRuns + summary.localAutonomy.cloudRuns;
  if (summary.meta.coverage.hasModelUsage && totalModels > 0) {
    const pct = Math.round(summary.localAutonomy.localRatio * 100);
    if (pct >= 1) {
      return {
        kind: "local",
        percent: Math.min(100, pct),
        numerator: summary.localAutonomy.localRuns,
        denominator: totalModels,
      };
    }
  }
  if (
    summary.localAutonomy.automationsExecuted > 0 &&
    typeof summary.localAutonomy.automationSuccessRate === "number"
  ) {
    const pct = Math.round(summary.localAutonomy.automationSuccessRate * 100);
    if (pct >= 1) {
      return {
        kind: "automation",
        percent: Math.min(100, pct),
        numerator: summary.localAutonomy.automationsSucceeded,
        denominator: summary.localAutonomy.automationsExecuted,
      };
    }
  }
  if (summary.meta.activeDays > 0) {
    const denom = summary.meta.period === "30d" ? 30 : 365;
    const pct = Math.min(
      100,
      Math.max(1, Math.round((summary.meta.activeDays / denom) * 100)),
    );
    return {
      kind: "active",
      percent: pct,
      numerator: summary.meta.activeDays,
      denominator: denom,
    };
  }
  return null;
}

function buildThreadSummary(
  summary: WrappedSummary,
): StoryThreadSummary | null {
  const room = summary.crew.highlightRoom;
  if (!room || room.messageCount < 4) return null;
  const exactDays = (summary.story?.highlightRoomDaily ?? [])
    .filter((d) => d.count > 0)
    .map((d) => ({ day: d.day, count: d.count }));
  if (exactDays.length > 0) {
    const sum = exactDays.reduce((acc, d) => acc + d.count, 0);
    return {
      title: room.title,
      totalMessages: Math.max(room.messageCount, sum),
      days: exactDays,
      hasExactDays: true,
    };
  }
  // Graceful fallback when viewing an older server payload lacking daily breakdown
  const chunks = Math.min(12, Math.max(3, Math.ceil(room.messageCount / 16)));
  const per = Math.floor(room.messageCount / chunks);
  const rem = room.messageCount - per * chunks;
  const fallbackDays: StoryDailyPoint[] = Array.from(
    { length: chunks },
    (_, i) => ({
      day: `${summary.meta.year}-${String(Math.min(12, i + 1)).padStart(2, "0")}-15`,
      count: per + (i < rem ? 1 : 0),
    }),
  ).filter((d) => d.count > 0);
  return {
    title: room.title,
    totalMessages: room.messageCount,
    days: fallbackDays,
    hasExactDays: false,
  };
}

function buildWorkdaySummary(
  summary: WrappedSummary,
): StoryWorkdaySummary | null {
  const pw = summary.story?.peakWorkday;
  if (pw && (pw.agentHours >= 1 || pw.totalEvents >= 5)) {
    return {
      day: pw.day,
      agentHours: pw.agentHours,
      totalEvents: pw.totalEvents,
      segments: pw.segments,
    };
  }
  return null;
}

export function deriveStoryViewModel(
  summary: WrappedSummary,
): HorizonStoryViewModel {
  const storyDaily = (summary.story?.dailyActivity ?? [])
    .filter((d) => d.totalEvents > 0)
    .map((d) => ({ day: d.day, count: d.totalEvents }));
  const isDailyExact = storyDaily.length > 0;
  const daily = isDailyExact ? storyDaily : buildFallbackDaily(summary);
  const since = summary.meta.installedAt?.slice(0, 10) ?? daily[0]?.day ?? null;

  const families = buildFamilySummary(summary);
  const mainModel = buildMainModelSummary(summary);
  const volume = buildVolumeSummary(summary);
  const devices = buildDevicesList(summary);
  const agentFlows = buildAgentFlows(summary);
  const hours = buildHoursSummary(summary);
  const pace = buildPaceSummary(summary, daily, isDailyExact);
  const ratioDots = buildRatioDotsSummary(summary);
  const hasNightWatch =
    summary.rhythm.afterHoursAutonomyCount > 0 ||
    summary.localAutonomy.automationsExecuted > 0;
  const longestThread = buildThreadSummary(summary);
  const workday = buildWorkdaySummary(summary);

  const slides: HorizonSlideId[] = [];
  if (summary.meta.totalEvents > 0 || summary.rhythm.totalMessages > 0) {
    slides.push("start");
  }
  if (families) slides.push("families");
  if (mainModel) slides.push("mainModel");
  if (volume) slides.push("volume");
  if (devices.length > 0 || summary.meta.coverage.hasModelUsage) {
    slides.push("hardware");
  }
  if (agentFlows.length > 0) slides.push("crewFlow");
  if (hours) slides.push("hours");
  if (pace) slides.push("pace");
  if (ratioDots) slides.push("ratioDots");
  if (hasNightWatch) slides.push("nightWatch");
  if (longestThread) slides.push("longestThread");
  if (workday) slides.push("workday");
  if (summary.meta.totalEvents > 0 || summary.meta.activeDays > 0) {
    slides.push("title");
  }
  slides.push("finale");

  return {
    summary,
    period: summary.meta.period,
    year: summary.meta.year,
    daily,
    isDailyExact,
    since,
    families,
    mainModel,
    volume,
    devices,
    agentFlows,
    hours,
    pace,
    ratioDots,
    hasNightWatch,
    longestThread,
    workday,
    slides,
  };
}

/* ───────────────────────── Locale Formatters ───────────────────────── */

export function formatStoryCount(value: number, locale: string): string {
  return Math.round(value).toLocaleString(locale === "en" ? "en-US" : locale);
}

export function formatStoryPercent(share: number, locale: string): string {
  return share.toLocaleString(locale === "en" ? "en-US" : locale, {
    style: "percent",
    maximumFractionDigits: 0,
  });
}

export function formatStoryTokens(tokens: number, locale: string): string {
  if (tokens >= 1_000_000_000) {
    return `${(tokens / 1_000_000_000).toLocaleString(locale === "en" ? "en-US" : locale, { maximumFractionDigits: 1 })}B`;
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toLocaleString(locale === "en" ? "en-US" : locale, { maximumFractionDigits: 1 })}M`;
  }
  if (tokens >= 10_000) {
    return `${(tokens / 1_000).toLocaleString(locale === "en" ? "en-US" : locale, { maximumFractionDigits: 0 })}K`;
  }
  return formatStoryCount(tokens, locale);
}

export function formatStoryClockHour(hour: number, locale: string): string {
  const n = ((Math.round(hour) % 24) + 24) % 24;
  if (locale.startsWith("zh")) {
    return `${String(n).padStart(2, "0")}:00`;
  }
  return `${n % 12 === 0 ? 12 : n % 12} ${n < 12 ? "AM" : "PM"}`;
}

function parseIsoUtc(raw: string): number {
  const normalized = raw.length === 7 ? `${raw}-15` : raw;
  const ts = Date.parse(normalized);
  return Number.isFinite(ts) ? ts : Date.UTC(2026, 0, 1);
}

export function formatStoryShortDay(day: string, locale: string): string {
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : locale, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(parseIsoUtc(day));
}

export function formatStoryLongDay(day: string, locale: string): string {
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : locale, {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(parseIsoUtc(day));
}

export function formatStoryLongDays(
  first: string,
  last: string,
  locale: string,
): string {
  if (first === last) return formatStoryLongDay(first, locale);
  const fmt = new Intl.DateTimeFormat(locale === "en" ? "en-US" : locale, {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
  return `${fmt.format(parseIsoUtc(first))} – ${fmt.format(parseIsoUtc(last))}`;
}

export function formatStoryShortPeriod(
  start: string,
  period: WrappedPeriod,
  locale: string,
): string {
  if (period === "30d" || start.length >= 10) {
    return formatStoryShortDay(start, locale);
  }
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : locale, {
    month: "short",
    timeZone: "UTC",
  }).format(parseIsoUtc(start));
}

export function formatStoryLongPeriod(
  start: string,
  period: WrappedPeriod,
  locale: string,
): string {
  if (period === "30d" || start.length >= 10) {
    return formatStoryLongDay(start, locale);
  }
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : locale, {
    month: "long",
    timeZone: "UTC",
  }).format(parseIsoUtc(start));
}
