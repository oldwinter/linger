import type {
  DesktopChangelogEntry,
  DesktopChangelogFeed,
  DesktopChangelogHighlight,
  DesktopChangelogLocaleBlock,
} from "@/features/auth/desktop-update";
import {
  compareSemver,
  normalizeSemver,
  parseSemver,
  sanitizePlainReleaseText,
} from "@/features/desktop-update/release-unbox-model";

export interface NormalizedChangelogHighlight {
  readonly title: string;
  readonly summary: string;
}

export interface NormalizedChangelogRelease {
  readonly version: string;
  readonly publishedAt: string;
  readonly headline: string;
  readonly summary: string;
  readonly highlights: readonly NormalizedChangelogHighlight[];
  readonly fixes: readonly string[];
}

export interface ResolvedAboutChangelog {
  readonly releases: readonly NormalizedChangelogRelease[];
  readonly currentVersion?: string;
  readonly matchedCurrentVersion?: string;
  readonly fallbackVersion?: string;
  readonly latestVersion?: string;
  readonly defaultExpandedVersion?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseLocaleBlock(raw: unknown): DesktopChangelogLocaleBlock | null {
  if (!isRecord(raw)) return null;
  const headline = typeof raw.headline === "string" ? raw.headline.trim() : "";
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  const highlights: DesktopChangelogHighlight[] = [];
  if (Array.isArray(raw.highlights)) {
    for (const item of raw.highlights) {
      if (!isRecord(item)) continue;
      const title = typeof item.title === "string" ? item.title.trim() : "";
      const itemSummary =
        typeof item.summary === "string" ? item.summary.trim() : "";
      if (!title && !itemSummary) continue;
      highlights.push({
        ...(typeof item.icon === "string" ? { icon: item.icon } : {}),
        title,
        summary: itemSummary,
      });
    }
  }
  const fixes: string[] = [];
  if (Array.isArray(raw.fixes)) {
    for (const fix of raw.fixes) {
      if (typeof fix === "string" && fix.trim()) {
        fixes.push(fix.trim());
      }
    }
  }
  if (!headline && !summary && highlights.length === 0 && fixes.length === 0) {
    return null;
  }
  return {
    headline,
    ...(summary ? { summary } : {}),
    highlights,
    fixes,
  };
}

/**
 * Parses an untrusted or build-time changelog payload into a valid
 * `DesktopChangelogFeed`, returning `null` when no valid releases exist.
 */
export function normalizeChangelogFeed(
  raw: unknown,
): DesktopChangelogFeed | null {
  if (!isRecord(raw) || !Array.isArray(raw.releases)) return null;
  const releases: DesktopChangelogEntry[] = [];
  for (const entry of raw.releases) {
    if (!isRecord(entry)) continue;
    const version = normalizeSemver(entry.version);
    if (!parseSemver(version)) continue;
    const zh = parseLocaleBlock(entry.zh);
    const en = parseLocaleBlock(entry.en);
    if (!zh && !en) continue;
    const emptyBlock: DesktopChangelogLocaleBlock = {
      headline: "",
      highlights: [],
      fixes: [],
    };
    releases.push({
      version,
      publishedAt:
        typeof entry.publishedAt === "string" ? entry.publishedAt.trim() : "",
      zh: zh ?? emptyBlock,
      en: en ?? emptyBlock,
    });
  }
  if (releases.length === 0) return null;
  return {
    schema: 1,
    generatedAt: typeof raw.generatedAt === "string" ? raw.generatedAt : "",
    releases,
  };
}

function normalizeReleaseForLocale(
  entry: DesktopChangelogEntry,
  isZh: boolean,
): NormalizedChangelogRelease | null {
  const version = normalizeSemver(entry.version);
  if (!parseSemver(version)) return null;

  const primary = parseLocaleBlock(isZh ? entry.zh : entry.en);
  const secondary = parseLocaleBlock(isZh ? entry.en : entry.zh);
  const block = primary ?? secondary;
  if (!block) return null;

  const headline = sanitizePlainReleaseText(block.headline);
  const summary = sanitizePlainReleaseText(block.summary);
  const highlights: NormalizedChangelogHighlight[] = [];
  for (const item of block.highlights) {
    const title = sanitizePlainReleaseText(item.title);
    const itemSummary = sanitizePlainReleaseText(item.summary);
    if (title || itemSummary) {
      highlights.push({ title, summary: itemSummary });
    }
  }
  const fixes = block.fixes
    .map((fix) => sanitizePlainReleaseText(fix))
    .filter((fix) => fix.length > 0);

  if (!headline && !summary && highlights.length === 0 && fixes.length === 0) {
    return null;
  }

  return {
    version,
    publishedAt: sanitizePlainReleaseText(entry.publishedAt),
    headline,
    summary: summary && summary !== headline ? summary : "",
    highlights,
    fixes,
  };
}

/**
 * Resolves a sorted, localized release history for Settings › About.
 *
 * When `currentVersion` is present but not yet listed separately in the feed
 * (for example a freshly cut patch build), selects the most recent release at
 * or below `currentVersion` (or the newest available entry) as `fallbackVersion`
 * so the dialog opens gracefully instead of failing or triggering update checks.
 */
export function resolveAboutChangelog(params: {
  readonly feed: DesktopChangelogFeed | null | undefined;
  readonly currentVersion?: string;
  readonly isZh: boolean;
}): ResolvedAboutChangelog {
  const normalizedCurrent = normalizeSemver(params.currentVersion);
  const validCurrent = parseSemver(normalizedCurrent)
    ? normalizedCurrent
    : undefined;

  const rawReleases = Array.isArray(params.feed?.releases)
    ? params.feed.releases
    : [];
  const seenVersions = new Set<string>();
  const releases: NormalizedChangelogRelease[] = [];

  for (const entry of rawReleases) {
    if (!entry || typeof entry !== "object") continue;
    const normalized = normalizeReleaseForLocale(entry, params.isZh);
    if (!normalized || seenVersions.has(normalized.version)) continue;
    seenVersions.add(normalized.version);
    releases.push(normalized);
  }

  releases.sort((a, b) => compareSemver(b.version, a.version));

  if (releases.length === 0) {
    return {
      releases: [],
      ...(validCurrent ? { currentVersion: validCurrent } : {}),
    };
  }

  const latestVersion = releases[0]?.version;
  const matchedCurrent = validCurrent
    ? releases.find((item) => item.version === validCurrent)?.version
    : undefined;

  let fallbackVersion: string | undefined;
  if (validCurrent && !matchedCurrent) {
    const atOrBelow = releases.find(
      (item) => compareSemver(item.version, validCurrent) <= 0,
    );
    fallbackVersion = atOrBelow?.version ?? latestVersion;
  }

  const defaultExpandedVersion =
    matchedCurrent ?? fallbackVersion ?? latestVersion;

  return {
    releases,
    ...(validCurrent ? { currentVersion: validCurrent } : {}),
    ...(matchedCurrent ? { matchedCurrentVersion: matchedCurrent } : {}),
    ...(fallbackVersion ? { fallbackVersion } : {}),
    ...(latestVersion ? { latestVersion } : {}),
    ...(defaultExpandedVersion ? { defaultExpandedVersion } : {}),
  };
}

/**
 * Lazily loads the repository's single-source-of-truth bilingual changelog
 * (`docs/changelog/releases.json`) for Web clients and offline fallback.
 */
export async function loadBundledChangelogFeed(): Promise<DesktopChangelogFeed | null> {
  try {
    const mod = await import("../../../../../docs/changelog/releases.json");
    const raw: unknown = "default" in mod ? mod.default : mod;
    return normalizeChangelogFeed(raw);
  } catch {
    return null;
  }
}
