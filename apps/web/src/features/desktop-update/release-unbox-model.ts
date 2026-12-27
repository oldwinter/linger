import type {
  DesktopChangelogEntry,
  DesktopChangelogFeed,
  DesktopChangelogHighlight,
  DesktopChangelogLocaleBlock,
  DesktopChangelogModule,
  DesktopUpdateGuardReport,
} from "@/features/auth/desktop-update";

export const MODULE_ACTIVITY_STORAGE_KEY =
  "lingerx.releaseUnbox.moduleActivity.v1";

const MAX_FOLDED_HIGHLIGHTS = 4;
const MAX_ACTIVITY_ENTRIES = 20;
const RECENCY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const SAFE_RELATIVE_ACTION_PATH_RE = /^[a-z0-9][a-z0-9/_-]{0,119}$/i;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

const MODULE_DEFAULT_ROUTE: Readonly<Record<DesktopChangelogModule, string>> = {
  models: "settings/models",
  voice: "settings/voice",
  wiki: "library/wiki",
  studio: "studio",
  briefing: "briefing",
  apps: "apps",
  computers: "computers",
  shortcuts: "settings/shortcuts",
  rooms: "rooms",
  settings: "settings/general",
};

const VALID_MODULES = new Set<DesktopChangelogModule>(
  Object.keys(MODULE_DEFAULT_ROUTE) as DesktopChangelogModule[],
);

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export interface ModuleActivityEntry {
  readonly count: number;
  readonly lastVisitedAt: number;
}

export type ModuleActivityMap = Readonly<
  Partial<Record<DesktopChangelogModule, ModuleActivityEntry>>
>;

export interface MergedReleaseHighlight {
  readonly id: string;
  readonly version: string;
  readonly icon: string;
  readonly title: string;
  readonly summary: string;
  readonly module: DesktopChangelogModule;
  readonly actionPath?: string;
  readonly releaseRank: number;
  readonly originalOrder: number;
}

export interface RankedReleaseHighlight extends MergedReleaseHighlight {
  readonly score: number;
  readonly targetPath: string;
}

export interface UnseenUpgradeRange {
  readonly shouldCheck: boolean;
  readonly baselineVersion?: string;
}

export interface MergedReleaseNotesResult {
  readonly matchedReleaseCount: number;
  readonly versions: readonly string[];
  readonly highlights: readonly MergedReleaseHighlight[];
  readonly fixCount: number;
}

export type GuardReportSummary =
  | { readonly kind: "kept_operations"; readonly count: number }
  | { readonly kind: "auto_resumed"; readonly count: number }
  | { readonly kind: "daemon_kept" }
  | { readonly kind: "clean_upgrade" }
  | { readonly kind: "none" };

export function normalizeSemver(version: unknown): string {
  return typeof version === "string" ? version.trim().replace(/^v/i, "") : "";
}

export function parseSemver(version: unknown): ParsedSemver | null {
  const normalized = normalizeSemver(version);
  const match = SEMVER_RE.exec(normalized);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  return { major, minor, patch, prerelease };
}

export function compareSemver(a: unknown, b: unknown): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const left = pa.prerelease[i];
    const right = pb.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNum !== null && rightNum !== null) return leftNum - rightNum;
    if (leftNum !== null) return -1;
    if (rightNum !== null) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : input[i]!;
  }
  return out;
}

/**
 * Strips raw HTML angle-bracket tags, control characters, and unsafe URI
 * schemes so changelog text renders strictly as plain text.
 */
export function sanitizePlainReleaseText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return stripControlChars(
    raw
      .replace(/<[^>]*>/g, "")
      .replace(/\b(?:javascript|vbscript|data|file):[^\s)]*/gi, ""),
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveUnseenUpgradeRange(params: {
  readonly currentVersion: unknown;
  readonly upgradedFrom?: unknown;
  readonly lastSeenChangelogVersion?: unknown;
}): UnseenUpgradeRange {
  const current = normalizeSemver(params.currentVersion);
  if (!parseSemver(current)) {
    return { shouldCheck: false };
  }

  const lastSeen = normalizeSemver(params.lastSeenChangelogVersion);
  const upgradedFrom = normalizeSemver(params.upgradedFrom);
  const hasValidLastSeen = Boolean(parseSemver(lastSeen));
  const hasValidUpgradedFrom = Boolean(parseSemver(upgradedFrom));

  if (hasValidLastSeen && compareSemver(lastSeen, current) >= 0) {
    return { shouldCheck: false };
  }

  const candidates: string[] = [];
  if (hasValidLastSeen && compareSemver(lastSeen, current) < 0) {
    candidates.push(lastSeen);
  }
  if (hasValidUpgradedFrom && compareSemver(upgradedFrom, current) < 0) {
    candidates.push(upgradedFrom);
  }
  if (candidates.length === 0) {
    return { shouldCheck: false };
  }

  // Pick the oldest unseen baseline so multi-version upgrades collapse all
  // unseen releases across (baselineVersion, currentVersion] into one card.
  candidates.sort((a, b) => compareSemver(a, b));
  return {
    shouldCheck: true,
    baselineVersion: candidates[0],
  };
}

export function classifyPathToModule(
  pathname: string,
): DesktopChangelogModule | null {
  if (typeof pathname !== "string" || !pathname) return null;
  const cleaned = pathname
    .replace(/^\/t\/[^/]+/, "")
    .replace(/^\/+/, "")
    .toLowerCase();
  if (!cleaned) return null;
  if (
    cleaned.startsWith("settings/models") ||
    cleaned.startsWith("settings/local-models")
  ) {
    return "models";
  }
  if (
    cleaned.startsWith("settings/voice") ||
    cleaned.startsWith("voices") ||
    cleaned.startsWith("hearing")
  ) {
    return "voice";
  }
  if (
    cleaned.startsWith("library/wiki") ||
    cleaned.startsWith("library/day") ||
    cleaned.startsWith("library/week")
  ) {
    return "wiki";
  }
  if (cleaned.startsWith("studio")) return "studio";
  if (cleaned.startsWith("briefing")) return "briefing";
  if (cleaned.startsWith("apps")) return "apps";
  if (
    cleaned.startsWith("computers") ||
    cleaned.startsWith("settings/computers")
  ) {
    return "computers";
  }
  if (cleaned.startsWith("settings/shortcuts")) return "shortcuts";
  if (cleaned.startsWith("rooms")) return "rooms";
  if (cleaned.startsWith("settings")) return "settings";
  return null;
}

export function readModuleActivity(
  storage: Pick<Storage, "getItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): ModuleActivityMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(MODULE_ACTIVITY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Partial<Record<DesktopChangelogModule, ModuleActivityEntry>> =
      {};
    let kept = 0;
    for (const [key, value] of Object.entries(parsed)) {
      if (kept >= MAX_ACTIVITY_ENTRIES) break;
      if (!VALID_MODULES.has(key as DesktopChangelogModule)) continue;
      if (!value || typeof value !== "object") continue;
      const rec = value as { count?: unknown; lastVisitedAt?: unknown };
      const count =
        typeof rec.count === "number" &&
        Number.isFinite(rec.count) &&
        rec.count > 0
          ? Math.min(10_000, Math.trunc(rec.count))
          : 0;
      const lastVisitedAt =
        typeof rec.lastVisitedAt === "number" &&
        Number.isFinite(rec.lastVisitedAt) &&
        rec.lastVisitedAt > 0
          ? Math.trunc(rec.lastVisitedAt)
          : 0;
      if (count > 0) {
        result[key as DesktopChangelogModule] = { count, lastVisitedAt };
        kept += 1;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function recordModuleVisit(
  pathname: string,
  nowMs = Date.now(),
  storage: Pick<Storage, "getItem" | "setItem"> | undefined = typeof window !==
  "undefined"
    ? window.localStorage
    : undefined,
): void {
  const mod = classifyPathToModule(pathname);
  if (!mod || !storage) return;
  try {
    const existing = readModuleActivity(storage);
    const prev = existing[mod];
    const next: Record<string, ModuleActivityEntry> = {
      ...existing,
      [mod]: {
        count: Math.min(10_000, (prev?.count ?? 0) + 1),
        lastVisitedAt: Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now(),
      },
    };
    storage.setItem(MODULE_ACTIVITY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function matchHighlightModuleText(text: string): DesktopChangelogModule | null {
  const haystack = text.toLowerCase();
  if (!haystack.trim()) return null;
  if (
    /\b(?:voice|tts|kokoro|speech|audio|read aloud)\b/i.test(haystack) ||
    /(?:\u8bed\u97f3|\u6717\u8bfb|\u97f3\u8272)/u.test(haystack)
  ) {
    return "voice";
  }
  if (
    /\b(?:model|models|qwen|llama|polystrata|byok|gpu|pi|huggingface|modelscope)\b/i.test(
      haystack,
    ) ||
    /(?:\u6a21\u578b|\u663e\u5361|\u4e0b\u8f7d\u6e90)/u.test(haystack)
  ) {
    return "models";
  }
  if (
    /\b(?:wiki|heatmap|weekly|daily|knowledge)\b/i.test(haystack) ||
    /(?:\u77e5\u8bc6\u5e93|\u70ed\u529b\u56fe|\u65e5\u5468\u62a5)/u.test(
      haystack,
    )
  ) {
    return "wiki";
  }
  if (
    /\b(?:studio|timelapse|live brows|browser)\b/i.test(haystack) ||
    /\u6d4f\u89c8/u.test(haystack)
  ) {
    return "studio";
  }
  if (/\b(?:briefing|digest)\b/i.test(haystack)) {
    return "briefing";
  }
  if (/\b(?:connector|oauth|webhook|integration|apps)\b/i.test(haystack)) {
    return "apps";
  }
  if (
    /\b(?:computer|daemon|tailscale|mesh|terminal|device|resource manager)\b/i.test(
      haystack,
    ) ||
    /(?:\u8d44\u6e90\u7ba1\u7406|\u7ec8\u7aef|\u7535\u8111)/u.test(haystack)
  ) {
    return "computers";
  }
  if (/\b(?:shortcut|hotkey|quick note)\b/i.test(haystack)) {
    return "shortcuts";
  }
  if (/\b(?:room|chat|message|avatar|agent)\b/i.test(haystack)) {
    return "rooms";
  }
  return null;
}

export function classifyHighlightModule(
  highlight: Pick<
    DesktopChangelogHighlight,
    "icon" | "title" | "summary" | "module"
  >,
): DesktopChangelogModule {
  if (highlight.module && VALID_MODULES.has(highlight.module)) {
    return highlight.module;
  }
  // Prefer explicit title semantics before inspecting longer summaries so
  // incidental summary mentions (e.g. a security highlight mentioning a local
  // review model) cannot hijack ranking across releases.
  const fromTitle = matchHighlightModuleText(highlight.title);
  if (fromTitle) {
    return fromTitle;
  }
  if (highlight.icon === "shield" || highlight.icon === "wrench") {
    return "settings";
  }
  const fromSummary = matchHighlightModuleText(highlight.summary);
  if (fromSummary) {
    return fromSummary;
  }
  if (highlight.icon === "cpu") return "models";
  if (highlight.icon === "plug") return "apps";
  if (highlight.icon === "message") return "rooms";
  return "settings";
}

function extractTenantPrefix(currentPathname: string): string {
  const match = /^(\/t\/[^/]+)/.exec(currentPathname);
  return match ? match[1]! : "";
}

export function resolveHighlightTargetPath(
  highlight: Pick<MergedReleaseHighlight, "module" | "actionPath">,
  currentPathname = typeof window !== "undefined"
    ? window.location.pathname
    : "",
): string {
  const rawAction =
    typeof highlight.actionPath === "string"
      ? highlight.actionPath.trim().replace(/^\/+/, "")
      : "";
  const relativeTarget =
    rawAction &&
    SAFE_RELATIVE_ACTION_PATH_RE.test(rawAction) &&
    !rawAction.includes("..") &&
    !rawAction.includes("//")
      ? rawAction
      : MODULE_DEFAULT_ROUTE[highlight.module];
  const tenantPrefix = extractTenantPrefix(currentPathname);
  return tenantPrefix
    ? `${tenantPrefix}/${relativeTarget}`
    : `/${relativeTarget}`;
}

function extractLocaleBlock(
  entry: DesktopChangelogEntry,
  isZh: boolean,
): DesktopChangelogLocaleBlock | undefined {
  const primary = isZh ? entry.zh : entry.en;
  const fallback = isZh ? entry.en : entry.zh;
  if (primary && typeof primary === "object") return primary;
  if (fallback && typeof fallback === "object") return fallback;
  return undefined;
}

export function mergeReleaseHighlights(params: {
  readonly feed: DesktopChangelogFeed | null | undefined;
  readonly baselineVersion?: string;
  readonly currentVersion: string;
  readonly isZh: boolean;
  readonly replayLatest?: boolean;
}): MergedReleaseNotesResult {
  const { feed, baselineVersion, currentVersion, isZh, replayLatest } = params;
  if (!feed || !Array.isArray(feed.releases) || feed.releases.length === 0) {
    return {
      matchedReleaseCount: 0,
      versions: [],
      highlights: [],
      fixCount: 0,
    };
  }

  const normalizedCurrent = normalizeSemver(currentVersion);
  const normalizedBaseline = normalizeSemver(baselineVersion);
  const hasValidCurrent = Boolean(parseSemver(normalizedCurrent));
  const hasValidBaseline = Boolean(parseSemver(normalizedBaseline));

  const validEntries = feed.releases
    .filter(
      (entry): entry is DesktopChangelogEntry =>
        entry !== null &&
        typeof entry === "object" &&
        Boolean(parseSemver(entry.version)),
    )
    .sort((a, b) => compareSemver(b.version, a.version));

  let matched: DesktopChangelogEntry[] = [];
  if (hasValidCurrent && hasValidBaseline) {
    matched = validEntries.filter(
      (entry) =>
        compareSemver(entry.version, normalizedBaseline) > 0 &&
        compareSemver(entry.version, normalizedCurrent) <= 0,
    );
  }
  if (matched.length === 0 && replayLatest) {
    const exact = hasValidCurrent
      ? validEntries.find(
          (entry) => normalizeSemver(entry.version) === normalizedCurrent,
        )
      : undefined;
    matched = exact ? [exact] : validEntries.slice(0, 1);
  }

  if (matched.length === 0) {
    return {
      matchedReleaseCount: 0,
      versions: [],
      highlights: [],
      fixCount: 0,
    };
  }

  const seenTitles = new Set<string>();
  const highlights: MergedReleaseHighlight[] = [];
  let fixCount = 0;
  let order = 0;

  matched.forEach((entry, releaseIndex) => {
    const block = extractLocaleBlock(entry, isZh);
    if (!block) return;
    if (Array.isArray(block.fixes)) {
      fixCount += block.fixes.filter(
        (fix) =>
          typeof fix === "string" && sanitizePlainReleaseText(fix).length > 0,
      ).length;
    }
    if (!Array.isArray(block.highlights)) return;
    for (const rawItem of block.highlights) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const title = sanitizePlainReleaseText(rawItem.title);
      const summary = sanitizePlainReleaseText(rawItem.summary);
      if (!title && !summary) continue;
      const dedupeKey = (title || summary).toLowerCase();
      if (seenTitles.has(dedupeKey)) continue;
      seenTitles.add(dedupeKey);
      const safeTitle = title || summary;
      const mod = classifyHighlightModule({
        icon: rawItem.icon,
        title: safeTitle,
        summary,
        module: rawItem.module,
      });
      highlights.push({
        id: `${normalizeSemver(entry.version)}-${order}`,
        version: normalizeSemver(entry.version),
        icon: typeof rawItem.icon === "string" ? rawItem.icon : "sparkles",
        title: safeTitle,
        summary,
        module: mod,
        ...(typeof rawItem.actionPath === "string"
          ? { actionPath: rawItem.actionPath }
          : {}),
        releaseRank: releaseIndex,
        originalOrder: order,
      });
      order += 1;
    }
  });

  return {
    matchedReleaseCount: matched.length,
    versions: matched.map((entry) => normalizeSemver(entry.version)),
    highlights,
    fixCount,
  };
}

export function rankHighlightsForUser(
  highlights: readonly MergedReleaseHighlight[],
  activity: ModuleActivityMap,
  currentPathname = typeof window !== "undefined"
    ? window.location.pathname
    : "",
  nowMs = Date.now(),
): {
  readonly topHighlight: RankedReleaseHighlight | null;
  readonly foldedHighlights: readonly RankedReleaseHighlight[];
  readonly hiddenCount: number;
} {
  if (!Array.isArray(highlights) || highlights.length === 0) {
    return { topHighlight: null, foldedHighlights: [], hiddenCount: 0 };
  }

  const scored: RankedReleaseHighlight[] = (
    highlights as readonly MergedReleaseHighlight[]
  ).map((item) => {
    const usage = activity[item.module];
    let score = 0;
    if (usage && usage.count > 0) {
      score += usage.count * 10;
      const ageMs = Math.max(0, nowMs - usage.lastVisitedAt);
      if (ageMs < RECENCY_WINDOW_MS) {
        score += Math.round((1 - ageMs / RECENCY_WINDOW_MS) * 8);
      }
    }
    return {
      ...item,
      score,
      targetPath: resolveHighlightTargetPath(item, currentPathname),
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.releaseRank !== b.releaseRank) return a.releaseRank - b.releaseRank;
    return a.originalOrder - b.originalOrder;
  });

  const [topHighlight, ...rest] = scored;
  const foldedHighlights = rest.slice(0, MAX_FOLDED_HIGHLIGHTS);
  const hiddenCount = Math.max(0, rest.length - foldedHighlights.length);
  return {
    topHighlight: topHighlight ?? null,
    foldedHighlights,
    hiddenCount,
  };
}

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function isValidIsoTimestamp(value: string): boolean {
  const trimmed = value.trim();
  const match = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzOffsetHour = match[10] ? Number(match[10]) : 0;
  const tzOffsetMinute = match[11] ? Number(match[11]) : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzOffsetHour > 23 ||
    tzOffsetMinute > 59
  ) {
    return false;
  }
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() + 1 !== month ||
    calendarDate.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(trimmed));
}

export function selectGuardReportSummary(
  report: DesktopUpdateGuardReport | null | undefined,
): GuardReportSummary {
  if (!report || typeof report !== "object") return { kind: "none" };
  const telemetry =
    report.daemonTelemetry &&
    typeof report.daemonTelemetry === "object" &&
    !Array.isArray(report.daemonTelemetry)
      ? report.daemonTelemetry
      : null;
  if (
    telemetry &&
    telemetry.attached === true &&
    Number.isFinite(telemetry.keptActiveOperations) &&
    telemetry.keptActiveOperations > 0
  ) {
    return {
      kind: "kept_operations",
      count: Math.trunc(telemetry.keptActiveOperations),
    };
  }
  if (
    telemetry &&
    Number.isFinite(telemetry.autoResumedTasks) &&
    telemetry.autoResumedTasks > 0
  ) {
    return {
      kind: "auto_resumed",
      count: Math.trunc(telemetry.autoResumedTasks),
    };
  }
  if (
    telemetry &&
    telemetry.attached === true &&
    Number.isFinite(telemetry.detachedDaemonsKept) &&
    telemetry.detachedDaemonsKept > 0
  ) {
    return { kind: "daemon_kept" };
  }
  const lastInstall =
    report.lastInstall &&
    typeof report.lastInstall === "object" &&
    !Array.isArray(report.lastInstall)
      ? report.lastInstall
      : null;
  if (
    lastInstall &&
    typeof lastInstall.version === "string" &&
    lastInstall.version.trim().length > 0 &&
    typeof lastInstall.installedAt === "string" &&
    isValidIsoTimestamp(lastInstall.installedAt)
  ) {
    return { kind: "clean_upgrade" };
  }
  return { kind: "none" };
}
