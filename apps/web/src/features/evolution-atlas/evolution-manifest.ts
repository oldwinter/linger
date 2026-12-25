import type {
  EvolutionEpochDefinition,
  EvolutionEpochId,
  EvolutionLineageDefinition,
  EvolutionLineageId,
  EvolutionNodeDefinition,
  FormalSpineRelease,
  GenesisTelemetry,
} from "./evolution-manifest-types";

export * from "./evolution-manifest-types";

export const GENESIS_TELEMETRY: GenesisTelemetry = {
  upstreamRepo: "simplexai-labs/linger",
  forkRepo: "oldwinter/linger",
  upstreamOriginTag: "desktop-v0.1.0",
  upstreamOriginDate: "2026-11-10",
  forkBaseCommit: "edc9f5de",
  forkBaseDate: "2026-11-12",
  firstForkPr: 4,
  firstForkCommit: "28df5e91",
  firstForkDate: "2026-11-13",
  // Snapshot of main at 437d790c2, excluding this release metadata PR.
  latestReleaseTag: "v0.14.0",
  latestReleaseDate: "2026-12-25",
  forkExclusiveCommits: 2790,
  formalReleases: 34,
  upstreamSyncs: 148,
  evolutionDays: 43,
  mergedPrs: 1302,
};

export const FORMAL_SPINE_RELEASES: readonly FormalSpineRelease[] = [
  { label: "PR #4", epochId: "genesis", focusNodeId: "herdr-my-rules" },
  {
    label: "v0.1.0",
    epochId: "genesis",
    versionMatch: "v0.1",
    focusNodeId: "lingerx-rebrand",
  },
  {
    label: "v0.2.0",
    epochId: "genesis",
    versionMatch: "v0.2",
    focusNodeId: "herdr-terminal-workbench",
  },
  {
    label: "v0.3.3",
    epochId: "silicon",
    versionMatch: "v0.3",
    focusNodeId: "omlx-silicon-24gb",
  },
  {
    label: "v0.4.0",
    epochId: "airlock",
    versionMatch: "v0.4",
    focusNodeId: "privacy-airlock-magpie",
  },
  {
    label: "v0.5.0",
    epochId: "craft",
    versionMatch: "v0.5",
    focusNodeId: "network-activity-telemetry",
  },
  {
    label: "v0.6.0",
    epochId: "craft",
    versionMatch: "v0.6",
    focusNodeId: "airgap-core-modules",
  },
  {
    label: "v0.7.0",
    epochId: "craft",
    versionMatch: "v0.7",
    focusNodeId: "point-chat-screen-pointer",
  },
  {
    label: "v0.8.0",
    epochId: "craft",
    versionMatch: "v0.8",
    focusNodeId: "automation-wave2-events",
  },
  {
    label: "v0.9.0",
    epochId: "craft",
    versionMatch: "v0.9",
    focusNodeId: "personal-suite-plan-a-v09",
  },
  {
    label: "v0.10.0",
    epochId: "craft",
    versionMatch: "v0.10",
    focusNodeId: "horizon-phase2-resource-manager",
  },
  {
    label: "v0.11.0",
    epochId: "craft",
    versionMatch: "v0.11",
    focusNodeId: "ios-swift-android-local-v011",
  },
  {
    label: "v0.12.0",
    epochId: "craft",
    versionMatch: "v0.12",
    focusNodeId: "local-models-voice-gateway-v012",
  },
  {
    label: "v0.13.0",
    epochId: "craft",
    versionMatch: "v0.13",
    focusNodeId: "multimodal-hub-hardware-fit-v013",
  },
  {
    label: "v0.14.0",
    epochId: "craft",
    versionMatch: "v0.14",
    focusNodeId: "model-storage-v014",
  },
];

export function parseSemverTuple(
  label: string,
): readonly [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][^\s]*)?$/iu.exec(label.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export type VersionMinorTuple = readonly [major: number, minor: number];

/**
 * Parses a semantic version or minor-series tag into a numeric `[major, minor]`
 * tuple (e.g. `"v0.10.4"`, `"0.10.0"`, `"v0.10"`, `"v0.12.0-beta.1"` -> `[0, 10]`).
 * Rejects non-version labels such as `"PR #4"` and malformed trailing suffixes.
 */
export function parseVersionMinorSeries(
  version: string | undefined,
): VersionMinorTuple | null {
  if (typeof version !== "string") return null;
  const trimmed = version.trim();
  if (!trimmed) return null;
  const match = /^v?(\d+)\.(\d+)(?:\.\d+(?:[-+][^\s]*)?)?$/iu.exec(trimmed);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

/**
 * Formats any valid semantic version or minor-series tag into a canonical
 * minor-series key (e.g. `"0.10.4"` -> `"v0.10"`, `"V0.1.2"` -> `"v0.1"`).
 */
export function formatVersionMinorKey(
  version: string | undefined,
): string | null {
  const series = parseVersionMinorSeries(version);
  if (!series) return null;
  return `v${series[0]}.${series[1]}`;
}

/**
 * Strictly compares two versions or minor-series tags by parsed `(major, minor)`
 * integers so double/triple-digit minors (`v0.10.x`, `v0.11.x`, `v0.12.x`,
 * `v0.100.x`, `v1.10.x`) never prefix-collide with `v0.1` or `v1.1`.
 */
export function matchesVersionMinorSeries(
  version: string | undefined,
  targetSeries: string | undefined,
): boolean {
  const left = parseVersionMinorSeries(version);
  const right = parseVersionMinorSeries(targetSeries);
  if (!left || !right) return false;
  return left[0] === right[0] && left[1] === right[1];
}

/**
 * Returns true when a milestone version belongs to a Genesis spine tick.
 * Uses strict semantic `(major, minor)` matching when `versionMatch` is set
 * (or when both are semver tags), and exact case-insensitive label equality
 * for non-semver ticks such as `"PR #4"`.
 */
export function matchesSpineTickVersion(
  version: string | undefined,
  tick: Pick<FormalSpineRelease, "label" | "versionMatch">,
): boolean {
  if (typeof version !== "string") return false;
  const trimmed = version.trim();
  if (!trimmed) return false;
  if (tick.versionMatch) {
    if (matchesVersionMinorSeries(trimmed, tick.versionMatch)) {
      return true;
    }
  } else if (matchesVersionMinorSeries(trimmed, tick.label)) {
    return true;
  }
  return trimmed.toLowerCase() === tick.label.trim().toLowerCase();
}

export function compareReleaseLabels(left: string, right: string): number {
  const leftSemver = parseSemverTuple(left);
  const rightSemver = parseSemverTuple(right);
  if (!leftSemver && !rightSemver) return left.localeCompare(right);
  if (!leftSemver) return -1;
  if (!rightSemver) return 1;
  if (leftSemver[0] !== rightSemver[0]) return leftSemver[0] - rightSemver[0];
  if (leftSemver[1] !== rightSemver[1]) return leftSemver[1] - rightSemver[1];
  if (leftSemver[2] !== rightSemver[2]) return leftSemver[2] - rightSemver[2];
  return left.localeCompare(right);
}

/**
 * Derives the ordered formal release spine by merging declared baseline ticks
 * with any newer released minor series present in `EVOLUTION_NODES`, preventing
 * future minor versions from ever being skipped on the top Genesis ruler.
 */
export function deriveFormalSpineReleases(
  nodes: readonly EvolutionNodeDefinition[] = EVOLUTION_NODES,
): readonly FormalSpineRelease[] {
  const entries = [...FORMAL_SPINE_RELEASES];
  const seenMinorKeys = new Set(
    entries
      .map((entry) => formatVersionMinorKey(entry.versionMatch ?? entry.label))
      .filter((key): key is string => Boolean(key)),
  );

  for (const node of nodes) {
    if (node.status !== "released") continue;
    const minorKey = formatVersionMinorKey(node.version);
    if (!minorKey || seenMinorKeys.has(minorKey)) continue;
    seenMinorKeys.add(minorKey);
    entries.push({
      label: `${minorKey}.0`,
      epochId: node.epochId,
      versionMatch: minorKey,
      focusNodeId: node.id,
    });
  }

  return entries.sort((a, b) => compareReleaseLabels(a.label, b.label));
}

/**
 * Normalizes a runtime Desktop/App version string into a display tag (e.g.
 * `"0.6.0"` -> `"v0.6.0"`), falling back to the manifest's latest shipped
 * release tag when unavailable or unversioned (`0.0.0`).
 */
export function resolveCurrentVersionTag(
  runningVersion?: string,
  fallbackTag: string = GENESIS_TELEMETRY.latestReleaseTag,
): string {
  const cleaned =
    typeof runningVersion === "string" ? runningVersion.trim() : "";
  if (!cleaned) return fallbackTag;
  const bare = cleaned.replace(/^v/i, "");
  if (!bare || /^0\.0\.0(?:[-+].*)?$/u.test(bare)) {
    return fallbackTag;
  }
  return /^\d/u.test(bare) ? `v${bare}` : cleaned;
}

export const EVOLUTION_EPOCHS: readonly EvolutionEpochDefinition[] = [
  {
    id: "genesis",
    numeral: "I",
    versionSpan: "PR #4 · v0.1.0 – v0.2.1",
    dateSpan: "2026-11-13 – 11-29",
  },
  {
    id: "silicon",
    numeral: "II",
    versionSpan: "v0.3.0 – v0.3.5",
    dateSpan: "2026-12-02 – 12-06",
  },
  {
    id: "airlock",
    numeral: "III",
    versionSpan: "v0.3.6 – v0.4.1",
    dateSpan: "2026-12-07 – 12-10",
  },
  {
    id: "craft",
    numeral: "IV",
    versionSpan: "v0.4.2 – v0.14.0",
    dateSpan: "2026-12-12 – 12-25",
  },
  {
    id: "horizon",
    numeral: "V",
    versionSpan: "Open PRs",
    versionSpanKey: "horizonVersionSpan",
    dateSpan: "Upcoming",
    dateSpanKey: "horizonDateSpan",
    isHorizon: true,
  },
];

export const EVOLUTION_LINEAGES: readonly EvolutionLineageDefinition[] = [
  {
    id: "sovereignty",
    shortcutKey: "1",
    swatchFamily: "lake",
    svgStrokeVar: "var(--color-lake-500)",
  },
  {
    id: "craft",
    shortcutKey: "2",
    swatchFamily: "sun",
    svgStrokeVar: "var(--color-sun-500)",
  },
  {
    id: "orchestration",
    shortcutKey: "3",
    swatchFamily: "bluebell",
    svgStrokeVar: "var(--color-bluebell-500)",
  },
  {
    id: "workbench",
    shortcutKey: "4",
    swatchFamily: "rain",
    svgStrokeVar: "var(--color-rain-500)",
  },
  {
    id: "knowledge",
    shortcutKey: "5",
    swatchFamily: "acorn",
    svgStrokeVar: "var(--color-acorn-500)",
  },
  {
    id: "horizon",
    shortcutKey: "6",
    swatchFamily: "lavender",
    svgStrokeVar: "var(--color-lavender-500)",
  },
];

export const LINEAGE_BY_ID: Readonly<
  Record<EvolutionLineageId, EvolutionLineageDefinition>
> = Object.fromEntries(
  EVOLUTION_LINEAGES.map((lineage) => [lineage.id, lineage]),
) as Record<EvolutionLineageId, EvolutionLineageDefinition>;

export const EPOCH_BY_ID: Readonly<
  Record<EvolutionEpochId, EvolutionEpochDefinition>
> = Object.fromEntries(
  EVOLUTION_EPOCHS.map((epoch) => [epoch.id, epoch]),
) as Record<EvolutionEpochId, EvolutionEpochDefinition>;

export const EVOLUTION_NODES: readonly EvolutionNodeDefinition[] = [
  // =========================================================================
  // EPOCH I · GENESIS & SOVEREIGNTY (2026-11-13 – 2026-11-29)
  // =========================================================================
  {
    id: "herdr-my-rules",
    epochId: "genesis",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.1.0",
    date: "2026-11-13",
    prs: [4],
    commits: ["28df5e91"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/my-rules" },
  },
  {
    id: "lingerx-rebrand",
    epochId: "genesis",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.1.0",
    date: "2026-11-25",
    prs: [57],
    commits: ["1089ce99"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/about" },
  },
  {
    id: "mobile-companion-genesis",
    epochId: "genesis",
    lineageId: "horizon",
    prominence: "milestone",
    status: "released",
    version: "v0.1.0",
    date: "2026-11-24",
    prs: [48, 98],
    commits: ["466a72cf", "af4060f6"],
    platforms: ["desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/phones" },
  },
  {
    id: "formal-tla-foundation",
    epochId: "genesis",
    lineageId: "horizon",
    prominence: "milestone",
    status: "released",
    version: "v0.2.0",
    date: "2026-11-26",
    prs: [40, 68, 73],
    commits: ["560da30c", "a517790c", "57696b25"],
    platforms: ["desktop", "web"],
    tier: "core",
    action: {
      kind: "info",
      repoPath: ".agents/skills/runner-operation-lifecycle",
      prNumber: 73,
    },
  },
  {
    id: "magpie-cockpit",
    epochId: "genesis",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.2.0",
    date: "2026-11-26",
    prs: [71],
    commits: ["56504501"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "computers",
    action: { kind: "route", pathSuffix: "/settings/system" },
  },
  {
    id: "town-dark-cmdk",
    epochId: "genesis",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.2.0",
    date: "2026-11-26",
    prs: [80],
    commits: ["ea0e222a"],
    parentIds: ["lingerx-rebrand"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "rooms",
    action: { kind: "command-palette" },
  },
  {
    id: "herdr-terminal-workbench",
    epochId: "genesis",
    lineageId: "workbench",
    prominence: "anchor",
    status: "released",
    version: "v0.2.0",
    date: "2026-11-27",
    prs: [77, 78, 82, 87],
    commits: ["18513c52", "60c1b643"],
    parentIds: ["herdr-my-rules"],
    platforms: ["web", "desktop", "android"],
    tier: "expert",
    activityModule: "computers",
    action: { kind: "terminal" },
  },

  // =========================================================================
  // EPOCH II · LOCAL SILICON & MOBILIZATION (2026-12-02 – 2026-12-06)
  // =========================================================================
  {
    id: "mcp-byor-pool",
    epochId: "silicon",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.3.2",
    date: "2026-12-04",
    prs: [252, 267],
    commits: ["10499f42", "199bb19e"],
    parentIds: ["magpie-cockpit"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "models",
    action: { kind: "route", pathSuffix: "/settings/models?tab=subscription" },
  },
  {
    id: "omlx-silicon-24gb",
    epochId: "silicon",
    lineageId: "sovereignty",
    prominence: "anchor",
    status: "released",
    version: "v0.3.3",
    date: "2026-12-05",
    prs: [328, 330, 335, 354, 394],
    commits: ["23f0813c", "fcabae42", "d6201a9e"],
    parentIds: ["magpie-cockpit"],
    platforms: ["desktop", "web"],
    tier: "expert",
    activityModule: "models",
    action: { kind: "route", pathSuffix: "/settings/models?tab=local" },
  },
  {
    id: "hud-island-handoff",
    epochId: "silicon",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.3.3",
    date: "2026-12-05",
    prs: [371, 378, 381, 386],
    commits: ["fba1f070", "44ae1ba9"],
    parentIds: ["lingerx-rebrand"],
    platforms: ["desktop", "android"],
    tier: "desktop",
    action: {
      kind: "desktop-shortcut",
      shortcutHintKey: "shortcutHintDynamicIsland",
      fallbackPathSuffix: "/settings/shortcuts",
    },
  },
  {
    id: "needs-you-inbox",
    epochId: "silicon",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.3.2",
    date: "2026-12-04",
    prs: [250, 349],
    commits: ["d09caf66", "2a392f80"],
    parentIds: ["herdr-my-rules"],
    platforms: ["web", "desktop", "android"],
    tier: "expert",
    activityModule: "rooms",
    action: { kind: "action-center", tab: "needs-you" },
  },
  {
    id: "specialist-mobilization",
    epochId: "silicon",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.3.2",
    date: "2026-12-04",
    prs: [230, 251, 277, 279],
    commits: ["d50c111f", "3baed882"],
    parentIds: ["herdr-my-rules"],
    platforms: ["web", "desktop", "android"],
    tier: "expert",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/data" },
    secondaryAction: {
      kind: "route",
      pathSuffix: "/settings/my-rules",
      labelKey: "actionOpenMyRules",
    },
  },
  {
    id: "worktree-diff-webhooks",
    epochId: "silicon",
    lineageId: "workbench",
    prominence: "milestone",
    status: "released",
    version: "v0.3.2",
    date: "2026-12-04",
    prs: [248, 249, 316],
    commits: ["1a1bb805", "474edf64"],
    parentIds: ["herdr-terminal-workbench"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "apps",
    action: { kind: "route", pathSuffix: "/apps?tab=webhooks" },
  },
  {
    id: "living-wiki-diff",
    epochId: "silicon",
    lineageId: "knowledge",
    prominence: "anchor",
    status: "released",
    version: "v0.3.5",
    date: "2026-12-06",
    prs: [487, 498, 499],
    commits: ["f6954572", "9434f3b7"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "wiki",
    action: { kind: "route", pathSuffix: "/library/wiki" },
  },
  {
    id: "live-studio-bot-fm",
    epochId: "silicon",
    lineageId: "horizon",
    prominence: "milestone",
    status: "released",
    version: "v0.3.3",
    date: "2026-12-05",
    prs: [377, 379, 380, 384, 385],
    commits: ["40f5b052", "a2fd9e4f"],
    parentIds: ["mobile-companion-genesis"],
    platforms: ["web", "desktop", "android"],
    tier: "labs",
    labFeatureId: "live-studio",
    activityModule: "studio",
    action: {
      kind: "lab-route",
      featureId: "live-studio",
      pathSuffix: "/studio",
    },
  },
  {
    id: "self-evolution-ratchet",
    epochId: "silicon",
    lineageId: "horizon",
    prominence: "anchor",
    status: "released",
    version: "v0.3.5",
    date: "2026-12-06",
    prs: [474],
    commits: ["eec90625"],
    parentIds: ["formal-tla-foundation"],
    platforms: ["desktop", "web"],
    tier: "core",
    action: {
      kind: "info",
      repoPath: "docs/self-evolution.md",
      prNumber: 474,
    },
  },

  // =========================================================================
  // EPOCH III · AIRLOCK, MESH & LIVING KNOWLEDGE (2026-12-07 – 2026-12-10)
  // =========================================================================
  {
    id: "privacy-airlock-magpie",
    epochId: "airlock",
    lineageId: "sovereignty",
    prominence: "anchor",
    status: "released",
    version: "v0.4.0",
    date: "2026-12-09",
    prs: [519, 528, 540, 644, 756],
    commits: ["ce586777", "0e5c8935"],
    parentIds: ["omlx-silicon-24gb"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/privacy-router" },
  },
  {
    id: "tailscale-mesh-antigravity",
    epochId: "airlock",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.4.0",
    date: "2026-12-09",
    prs: [695, 696, 702, 749],
    commits: ["64304727", "bcc9f853", "b63c27d0"],
    parentIds: ["mcp-byor-pool"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "computers",
    action: { kind: "route", pathSuffix: "/settings/computers" },
  },
  {
    id: "seamless-updates-about",
    epochId: "airlock",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.4.0",
    date: "2026-12-09",
    prs: [584, 586, 715, 744],
    commits: ["32ffec8e", "4b4cf609", "3c4fedf2"],
    parentIds: ["lingerx-rebrand"],
    platforms: ["desktop", "web"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/about" },
  },
  {
    id: "custom-rail-town-polish",
    epochId: "airlock",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.4.1",
    date: "2026-12-10",
    prs: [725, 745, 797],
    commits: ["d5d441a2", "f773e6e2"],
    parentIds: ["town-dark-cmdk"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/general" },
  },
  {
    id: "side-chat-btw",
    epochId: "airlock",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.4.1",
    date: "2026-12-09",
    prs: [500, 505, 747, 790],
    commits: ["c6e932bc", "fcaa9f03"],
    parentIds: ["specialist-mobilization"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "rooms",
    action: { kind: "route", pathSuffix: "/rooms" },
  },
  {
    id: "cli-parity-tierc",
    epochId: "airlock",
    lineageId: "workbench",
    prominence: "milestone",
    status: "released",
    version: "v0.3.10",
    date: "2026-12-08",
    prs: [588, 617, 661, 670],
    commits: ["6597c029", "ac9e41c1"],
    parentIds: ["worktree-diff-webhooks"],
    platforms: ["web", "desktop", "android"],
    tier: "expert",
    activityModule: "computers",
    action: { kind: "terminal" },
    secondaryAction: {
      kind: "route",
      pathSuffix: "/settings/computers",
      labelKey: "actionOpenComputers",
    },
  },
  {
    id: "wiki-obsidian-garden",
    epochId: "airlock",
    lineageId: "knowledge",
    prominence: "milestone",
    status: "released",
    version: "v0.4.0",
    date: "2026-12-09",
    prs: [604, 726, 737, 769],
    commits: ["fb0bd549", "b8a5c04c", "d7e03aba"],
    parentIds: ["living-wiki-diff"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "wiki",
    action: { kind: "route", pathSuffix: "/library/wiki" },
  },
  {
    id: "personal-pulse-workspace",
    epochId: "airlock",
    lineageId: "knowledge",
    prominence: "milestone",
    status: "released",
    version: "v0.4.2",
    date: "2026-12-12",
    prs: [735, 810],
    commits: ["241753de", "c37dce2f"],
    parentIds: ["living-wiki-diff"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "wiki",
    action: { kind: "route", pathSuffix: "/moments" },
  },
  {
    id: "android-hybrid-v2",
    epochId: "airlock",
    lineageId: "horizon",
    prominence: "anchor",
    status: "released",
    version: "v0.4.0",
    date: "2026-12-09",
    prs: [614, 616, 751, 787, 806],
    commits: ["0e5a9297", "09a40abc", "00c4cd54"],
    parentIds: ["mobile-companion-genesis"],
    platforms: ["android", "desktop"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/phones" },
  },
  {
    id: "harness2-rsi",
    epochId: "airlock",
    lineageId: "horizon",
    prominence: "milestone",
    status: "released",
    version: "v0.3.10",
    date: "2026-12-08",
    prs: [634],
    commits: ["0ec62299"],
    parentIds: ["self-evolution-ratchet"],
    platforms: ["desktop", "web"],
    tier: "core",
    action: {
      kind: "info",
      repoPath: "evolution/rsi/README.md",
      prNumber: 634,
    },
  },

  // =========================================================================
  // EPOCH IV · CLARITY, GOVERNANCE & CRAFT (2026-12-12 – 2026-12-15)
  // =========================================================================
  {
    id: "network-activity-telemetry",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "anchor",
    status: "released",
    version: "v0.5.0",
    date: "2026-12-12",
    prs: [830, 831, 840, 842, 847, 872, 891],
    commits: ["b6dc384c", "2240e1f8", "2cc62a25"],
    parentIds: ["privacy-airlock-magpie", "tailscale-mesh-antigravity"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "computers",
    action: { kind: "route", pathSuffix: "/settings/system?tab=network" },
  },
  {
    id: "raycast-quick-panel-graphite",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.5.0",
    date: "2026-12-12",
    prs: [838, 839, 882, 886, 972],
    commits: ["5c6c9933", "62ac291b", "096e62d7", "762a9653"],
    parentIds: ["hud-island-handoff", "custom-rail-town-polish"],
    platforms: ["desktop", "web", "android"],
    tier: "desktop",
    activityModule: "shortcuts",
    action: {
      kind: "desktop-shortcut",
      shortcutHintKey: "shortcutHintQuickPanel",
      fallbackPathSuffix: "/settings/shortcuts",
    },
  },
  {
    id: "simple-expert-modes",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [921, 920],
    commits: ["646dc3ec", "f2831881"],
    parentIds: ["custom-rail-town-polish"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/general" },
  },
  {
    id: "shell-survive-harnesses",
    epochId: "craft",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [960, 955, 956, 957, 974, 987],
    commits: ["bc075d25", "a9cb414f", "7a2e6d1f"],
    parentIds: ["seamless-updates-about"],
    platforms: ["desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/about" },
  },
  {
    id: "orca-work-items",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.5.0",
    date: "2026-12-12",
    prs: [833, 884, 885],
    commits: ["aaa17c1e", "5f45defa", "da806728"],
    parentIds: ["needs-you-inbox"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "rooms",
    action: { kind: "route", pathSuffix: "/dashboard" },
  },
  {
    id: "skills-hub-routines",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [829, 837, 954, 958, 973],
    commits: ["274367fc", "abdeed67", "95a00596"],
    parentIds: ["side-chat-btw"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "rooms",
    action: { kind: "route", pathSuffix: "/automations" },
  },
  {
    id: "resumable-project-terminals",
    epochId: "craft",
    lineageId: "workbench",
    prominence: "anchor",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [883, 919],
    commits: ["c1fce71d", "d9853d93"],
    parentIds: ["cli-parity-tierc"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "computers",
    action: { kind: "terminal" },
  },
  {
    id: "token-efficiency-forget",
    epochId: "craft",
    lineageId: "knowledge",
    prominence: "anchor",
    status: "released",
    version: "v0.5.0",
    date: "2026-12-12",
    prs: [832, 834, 835, 844, 845, 846, 933],
    commits: ["d1e8e026", "b92c03e3", "8da3bc94"],
    parentIds: ["wiki-obsidian-garden", "personal-pulse-workspace"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "wiki",
    action: { kind: "route", pathSuffix: "/settings/system-models" },
  },
  {
    id: "labs-opt-in-portal",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "anchor",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [805, 807, 875, 877, 881, 975],
    commits: ["8fd82645", "ed951569", "79d32357"],
    parentIds: ["live-studio-bot-fm", "android-hybrid-v2", "harness2-rsi"],
    platforms: ["web", "desktop", "android"],
    tier: "labs",
    labFeatureId: "tear-off-pinned-cards",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/labs" },
  },
  {
    id: "horizon-ondemand-packs",
    epochId: "craft",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [982, 984, 1005],
    commits: ["9e060e6f", "b106456e", "58a1d10f"],
    parentIds: ["shell-survive-harnesses"],
    platforms: ["desktop", "android"],
    tier: "desktop",
    action: {
      kind: "info",
      repoPath: "apps/desktop/src/main",
      prNumber: 982,
    },
  },
  {
    id: "horizon-agent-migration",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [983],
    commits: ["0005aa4f"],
    parentIds: ["network-activity-telemetry"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/data" },
  },
  {
    id: "horizon-my-helpers",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-14",
    prs: [979, 980, 981],
    commits: ["3cb98813", "96665479", "6023cc2f"],
    parentIds: ["skills-hub-routines"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "rooms",
    action: { kind: "helpers" },
    secondaryAction: {
      kind: "route",
      pathSuffix: "/settings/general",
      labelKey: "actionOpenGeneralSettings",
    },
  },
  {
    id: "airgap-core-modules",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "anchor",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [1009, 1019, 1033],
    commits: ["8e51b552", "438f4c7b", "91fba121"],
    parentIds: ["network-activity-telemetry"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/modules" },
  },
  {
    id: "companion-cloud-e2ee",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "anchor",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [1012, 1016, 1025, 1026, 1028],
    commits: ["4a58a226", "7a2d55c9", "2de7d4aa"],
    parentIds: ["android-hybrid-v2", "wiki-obsidian-garden"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/companion" },
  },
  {
    id: "local-vaults-health-checkup",
    epochId: "craft",
    lineageId: "knowledge",
    prominence: "milestone",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [1003, 1006, 1029],
    commits: ["5614a347", "8e0c1d9c", "f590c5e6"],
    parentIds: ["token-efficiency-forget"],
    platforms: ["web", "desktop"],
    tier: "expert",
    activityModule: "models",
    action: {
      kind: "route",
      pathSuffix: "/settings/knowledge-vaults",
      labelKey: "actionOpenKnowledgeVaults",
    },
    secondaryAction: {
      kind: "route",
      pathSuffix: "/settings/models?checkup=open",
      labelKey: "actionOpenModelCheckup",
    },
  },
  {
    id: "world-radio-compact-tabs",
    epochId: "craft",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.6.0",
    date: "2026-12-13",
    prs: [1015, 1034],
    commits: ["0391270b", "5a94ebb7"],
    parentIds: ["raycast-quick-panel-graphite"],
    platforms: ["web", "desktop"],
    tier: "labs",
    labFeatureId: "voice-companion-bot-fm",
    activityModule: "rooms",
    action: {
      kind: "lab-route",
      featureId: "voice-companion-bot-fm",
      pathSuffix: "/radio",
    },
  },

  // --- v0.7.0 & v0.7.1 Shipped Milestones ---
  {
    id: "horizon-restart-resume-l2",
    epochId: "craft",
    lineageId: "workbench",
    prominence: "anchor",
    status: "released",
    version: "v0.7.0",
    date: "2026-12-14",
    prs: [1020, 1114, 1077],
    commits: ["080fcf7a", "745a1fcf", "a3b79612"],
    parentIds: ["resumable-project-terminals"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/general" },
  },
  {
    id: "horizon-another-me-crew",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.7.0",
    date: "2026-12-14",
    prs: [986, 1024, 1170],
    commits: ["73c66103", "071b84b0", "bf67a79f"],
    parentIds: ["horizon-my-helpers"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/my-rules" },
  },
  {
    id: "point-chat-screen-pointer",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.7.0",
    date: "2026-12-14",
    prs: [1042, 1145, 1147, 1159],
    commits: ["a8bb821e", "0029d6c7", "41f3f3da"],
    parentIds: ["raycast-quick-panel-graphite", "side-chat-btw"],
    platforms: ["desktop", "web"],
    tier: "desktop",
    activityModule: "shortcuts",
    action: {
      kind: "desktop-shortcut",
      shortcutHintKey: "shortcutHintPointChat",
      fallbackPathSuffix: "/settings/shortcuts",
    },
  },
  {
    id: "agent-inheritance-automation-cli",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.7.0",
    date: "2026-12-14",
    prs: [1070, 1045, 1105, 1206],
    commits: ["f513b5bb", "68c87262", "cf4968ca", "eb4fe386"],
    parentIds: ["skills-hub-routines", "cli-parity-tierc"],
    platforms: ["web", "desktop", "android"],
    tier: "expert",
    activityModule: "rooms",
    action: { kind: "route", pathSuffix: "/automations" },
  },
  {
    id: "voice-cloning-memory-hardening",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.7.1",
    date: "2026-12-14",
    prs: [1071, 1285, 1250, 1232, 1234],
    commits: ["a1ff531f", "bc1ebd84", "3ffcfffc"],
    parentIds: ["airgap-core-modules", "omlx-silicon-24gb"],
    platforms: ["desktop", "web"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/voice" },
    secondaryAction: {
      kind: "route",
      pathSuffix: "/settings/privacy-router",
      labelKey: "actionOpenPrivacyRouter",
    },
  },

  // --- v0.8.0 Shipped Milestones ---
  {
    id: "automation-wave2-events",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.8.0",
    date: "2026-12-15",
    prs: [1245, 1292, 1290, 1314, 1395],
    commits: ["6dc7f017", "d27275ce", "5b7b1d79"],
    parentIds: ["agent-inheritance-automation-cli"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "rooms",
    action: { kind: "route", pathSuffix: "/automations" },
  },
  {
    id: "decision-receipts-workspace-polish",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.8.0",
    date: "2026-12-15",
    prs: [1413, 1287, 1391, 1336, 1337],
    commits: ["c14d1838", "bc45d217", "796c17d9"],
    parentIds: ["point-chat-screen-pointer", "resumable-project-terminals"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
    secondaryAction: {
      kind: "terminal",
      labelKey: "actionOpenTerminal",
    },
  },
  {
    id: "cross-platform-resilience-v08",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "milestone",
    status: "released",
    version: "v0.8.0",
    date: "2026-12-15",
    prs: [1414, 1357, 1350, 1396, 1422],
    commits: ["49ab8a4e", "8108e0fa", "a98bf487"],
    parentIds: ["companion-cloud-e2ee", "labs-opt-in-portal"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/companion" },
  },

  // --- v0.9.0 Shipped Milestones ---
  {
    id: "horizon-pluggable-im-channels",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "anchor",
    status: "released",
    version: "v0.9.0",
    date: "2026-12-15",
    prs: [1385],
    commits: ["79eb9354"],
    parentIds: ["cross-platform-resilience-v08"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/channels" },
  },
  {
    id: "personal-suite-plan-a-v09",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.9.0",
    date: "2026-12-15",
    prs: [1397, 1415, 1416, 1538, 1581],
    commits: ["3ebc578d", "4e8dda06"],
    parentIds: [
      "decision-receipts-workspace-polish",
      "cross-platform-resilience-v08",
    ],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
    secondaryAction: {
      kind: "terminal",
      labelKey: "actionOpenTerminal",
    },
  },

  // --- v0.10.0 Shipped Milestones ---
  {
    id: "horizon-crew-async-diagnosis",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.10.0",
    date: "2026-12-19",
    prs: [1392],
    commits: ["aa2a6275"],
    parentIds: ["horizon-another-me-crew"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/my-rules" },
  },
  {
    id: "native-wrapped-progressive-ui",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.10.0",
    date: "2026-12-19",
    prs: [1641, 1705, 1597],
    commits: ["905a128a", "359d8a1c", "78078e0c"],
    parentIds: ["simple-expert-modes", "personal-suite-plan-a-v09"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "rooms",
    action: { kind: "route", pathSuffix: "/wrapped" },
  },
  {
    id: "discord-channel-automation-p2",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.10.0",
    date: "2026-12-19",
    prs: [1603, 1684, 1474, 1668, 1703],
    commits: ["1f966dfa", "a9bd5f2f", "96772d96", "ddddd880"],
    parentIds: ["automation-wave2-events", "horizon-pluggable-im-channels"],
    platforms: ["web", "desktop", "android"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/channels" },
  },
  {
    id: "horizon-phase2-resource-manager",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "anchor",
    status: "released",
    version: "v0.10.0",
    date: "2026-12-19",
    prs: [1507],
    commits: ["65183619"],
    parentIds: ["voice-cloning-memory-hardening"],
    platforms: ["desktop", "web"],
    tier: "expert",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/system?tab=resources" },
  },

  // --- v0.11.0 Shipped Milestones ---
  {
    id: "ios-swift-android-local-v011",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "anchor",
    status: "released",
    version: "v0.11.0",
    date: "2026-12-21",
    prs: [1844, 1857, 1871, 1880, 1893, 1903, 1898],
    commits: ["047f504b", "0cc171f1", "53407ff9", "0a08f773", "5665ff51"],
    parentIds: ["android-hybrid-v2", "companion-cloud-e2ee"],
    platforms: ["ios", "android", "desktop"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/phones" },
  },
  {
    id: "feishu-slack-im-channels",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.11.0",
    date: "2026-12-21",
    prs: [1839, 1868, 1875, 1886, 1896, 1905],
    commits: ["0dab7668", "ce31517e", "5a756bb3"],
    parentIds: [
      "discord-channel-automation-p2",
      "horizon-pluggable-im-channels",
    ],
    platforms: ["web", "desktop", "android", "ios"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/channels" },
  },
  {
    id: "group-threads-steer-calm-ux",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.11.0",
    date: "2026-12-21",
    prs: [1867, 1860, 1889, 1897, 1881, 1902],
    commits: ["b754105d", "181726dd", "4d7b2d47", "21f2049d", "32689a8d"],
    parentIds: [
      "native-wrapped-progressive-ui",
      "point-chat-screen-pointer",
      "side-chat-btw",
    ],
    platforms: ["web", "desktop", "android", "ios"],
    tier: "core",
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "citations-dream-curation-v011",
    epochId: "craft",
    lineageId: "knowledge",
    prominence: "milestone",
    status: "released",
    version: "v0.11.0",
    date: "2026-12-21",
    prs: [1856, 1863, 1890, 1895, 1904],
    commits: ["6679f48a", "bf3a7764", "7fd387df", "62c0cf4b", "1b31071a"],
    parentIds: ["local-vaults-health-checkup", "token-efficiency-forget"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "wiki",
    action: { kind: "route", pathSuffix: "/library/wiki" },
  },
  {
    id: "cloud-passthrough-concurrency-v011",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.11.0",
    date: "2026-12-21",
    prs: [1865, 1899, 1900, 1901, 1892, 1907],
    commits: ["5315b7c8", "5edba9e5", "be1c86f1", "e2f736b2", "8ce1a970"],
    parentIds: ["horizon-phase2-resource-manager", "horizon-restart-resume-l2"],
    platforms: ["desktop", "web", "android", "ios"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/about" },
  },

  // --- v0.12.0 Shipped Milestones ---
  {
    id: "local-models-voice-gateway-v012",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "anchor",
    status: "released",
    version: "v0.12.0",
    date: "2026-12-22",
    prs: [1948, 1962, 1953, 1956],
    commits: ["db9693aa", "d28993dd", "69db6aff", "f269a1b1"],
    parentIds: [
      "cloud-passthrough-concurrency-v011",
      "voice-cloning-memory-hardening",
    ],
    platforms: ["desktop", "web"],
    tier: "core",
    activityModule: "models",
    action: { kind: "route", pathSuffix: "/settings/gateway" },
  },
  {
    id: "storage-files-library-trash-v012",
    epochId: "craft",
    lineageId: "knowledge",
    prominence: "anchor",
    status: "released",
    version: "v0.12.0",
    date: "2026-12-22",
    prs: [1954, 1960, 1966, 1937, 1936],
    commits: ["94b2a36c", "3412482b", "7a4019b6", "1fa39fdd", "a7bbe1b7"],
    parentIds: ["citations-dream-curation-v011", "local-vaults-health-checkup"],
    platforms: ["web", "desktop"],
    tier: "core",
    activityModule: "wiki",
    action: { kind: "route", pathSuffix: "/settings/data" },
  },
  {
    id: "settings-mcp-orca-resources-v012",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.12.0",
    date: "2026-12-22",
    prs: [1951, 1950, 1933, 1927, 1957, 1935],
    commits: ["998c0387", "b24a3234", "504dbb8c", "5bb5a95b", "ac949e84"],
    parentIds: [
      "group-threads-steer-calm-ux",
      "horizon-phase2-resource-manager",
    ],
    platforms: ["desktop", "web"],
    tier: "core",
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/resources" },
  },
  {
    id: "nine-im-channels-sidechat-v012",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.12.0",
    date: "2026-12-22",
    prs: [1929, 1942, 1955, 1974, 1939, 1938],
    commits: ["f1253948", "e50a233f", "8bcffb47", "1777d633", "5be0cf4e"],
    parentIds: ["feishu-slack-im-channels", "group-threads-steer-calm-ux"],
    platforms: ["web", "desktop", "android", "ios"],
    tier: "core",
    activityModule: "rooms",
    action: { kind: "route", pathSuffix: "/settings/channels" },
  },
  {
    id: "developer-mode-cdp-media-pin-v012",
    epochId: "craft",
    lineageId: "workbench",
    prominence: "milestone",
    status: "released",
    version: "v0.12.0",
    date: "2026-12-22",
    prs: [1949, 1961, 1931, 1944, 1928],
    commits: ["75853e97", "c0fe764f", "86b09a7b", "2d3abbf6", "b282c7be"],
    parentIds: [
      "horizon-restart-resume-l2",
      "cloud-passthrough-concurrency-v011",
    ],
    platforms: ["desktop", "web"],
    tier: "expert",
    activityModule: "computers",
    action: { kind: "route", pathSuffix: "/settings/system" },
  },
  {
    id: "point-chat-shield-region-auto-v012",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "milestone",
    status: "released",
    version: "v0.12.0",
    date: "2026-12-22",
    prs: [1952, 1930, 1932],
    commits: ["3b3ce962", "3bee97c7", "88aa8e47"],
    parentIds: ["point-chat-screen-pointer", "ios-swift-android-local-v011"],
    platforms: ["desktop", "web"],
    tier: "core",
    activityModule: "shortcuts",
    action: { kind: "route", pathSuffix: "/settings/point-chat" },
  },

  // --- v0.13.0 Shipped Milestones ---
  {
    id: "multimodal-hub-hardware-fit-v013",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "anchor",
    status: "released",
    version: "v0.13.0",
    date: "2026-12-22",
    prs: [1994, 1995],
    commits: ["a7e521c6", "ad63d51a"],
    parentIds: ["local-models-voice-gateway-v012"],
    platforms: ["desktop", "web"],
    tier: "core",
    recentDelta: true,
    activityModule: "models",
    action: { kind: "route", pathSuffix: "/settings/models" },
  },
  {
    id: "dsh-extensions-bridge-streaming-v013",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "anchor",
    status: "released",
    version: "v0.13.0",
    date: "2026-12-22",
    prs: [2004, 2003, 2028],
    commits: ["07568220", "fc2bba88", "5496eed3"],
    parentIds: [
      "settings-mcp-orca-resources-v012",
      "nine-im-channels-sidechat-v012",
    ],
    platforms: ["desktop", "web"],
    tier: "core",
    recentDelta: true,
    activityModule: "settings",
    action: {
      kind: "route",
      pathSuffix: "/settings/tools/deepseek-extensions",
    },
  },
  {
    id: "cua-human-takeover-guard-v013",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "anchor",
    status: "released",
    version: "v0.13.0",
    date: "2026-12-22",
    prs: [1991, 2019],
    commits: ["99a4adfc", "d159c559"],
    parentIds: [
      "point-chat-shield-region-auto-v012",
      "developer-mode-cdp-media-pin-v012",
    ],
    platforms: ["desktop", "web"],
    tier: "core",
    recentDelta: true,
    activityModule: "computers",
    action: { kind: "route", pathSuffix: "/settings/tools/computer-use" },
  },
  {
    id: "markdown-inline-preview-editor-v013",
    epochId: "craft",
    lineageId: "knowledge",
    prominence: "anchor",
    status: "released",
    version: "v0.13.0",
    date: "2026-12-22",
    prs: [2000, 2022],
    commits: ["2bdb5b0e", "e23dab9c"],
    parentIds: ["storage-files-library-trash-v012"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "wiki",
    action: { kind: "route", pathSuffix: "/library/wiki" },
  },
  {
    id: "single-reply-read-aloud-atlas-v013",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.13.0",
    date: "2026-12-22",
    prs: [2005, 2021, 2010, 2015, 2020, 2024, 2029],
    commits: ["0aed93b9", "f45c15b2", "ca3ed0b6", "d16df18f"],
    parentIds: [
      "settings-mcp-orca-resources-v012",
      "group-threads-steer-calm-ux",
    ],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },

  // --- v0.14.0 Candidate Milestones ---
  {
    id: "model-storage-v014",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "anchor",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2018],
    commits: ["130e1766"],
    parentIds: ["multimodal-hub-hardware-fit-v013"],
    platforms: ["desktop"],
    tier: "desktop",
    recentDelta: true,
    activityModule: "models",
    action: { kind: "route", pathSuffix: "/settings/models" },
  },
  {
    id: "model-recovery-v014",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2011],
    commits: ["1000321c"],
    parentIds: ["local-models-voice-gateway-v012"],
    platforms: ["desktop"],
    tier: "desktop",
    recentDelta: true,
    activityModule: "models",
    action: { kind: "route", pathSuffix: "/settings/models" },
  },
  {
    id: "local-model-metrics-v014",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2050],
    commits: ["4c78c0ff"],
    parentIds: ["multimodal-hub-hardware-fit-v013"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "models",
    action: { kind: "route", pathSuffix: "/settings/models" },
  },
  {
    id: "chat-controls-v014",
    epochId: "craft",
    lineageId: "craft",
    prominence: "anchor",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [1989],
    commits: ["6078c84e"],
    parentIds: ["single-reply-read-aloud-atlas-v013"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "offline-math-v014",
    epochId: "craft",
    lineageId: "knowledge",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [1989],
    commits: ["6078c84e"],
    parentIds: ["group-threads-steer-calm-ux"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "codex-follow-up-v014",
    epochId: "craft",
    lineageId: "workbench",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2044, 2128],
    commits: ["8063556a", "3f74bf09"],
    parentIds: ["cua-human-takeover-guard-v013"],
    platforms: ["desktop"],
    tier: "desktop",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "prompt-history-v014",
    epochId: "craft",
    lineageId: "knowledge",
    prominence: "anchor",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2042, 2100],
    commits: ["473123dd", "1ee2e8a8"],
    parentIds: ["chat-controls-v014"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "draft-templates-v014",
    epochId: "craft",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2055],
    commits: ["896489e4"],
    parentIds: ["chat-controls-v014"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "sidebar-status-v014",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2176],
    commits: ["d219fe84"],
    parentIds: ["custom-rail-town-polish"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "command-palette-v014",
    epochId: "craft",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2177],
    commits: ["a60c27af"],
    parentIds: ["town-dark-cmdk"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    action: {
      kind: "info",
      repoPath: "apps/web/src/features/search/command-palette-lingerx",
      prNumber: 2177,
    },
  },
  {
    id: "desktop-controls-v014",
    epochId: "craft",
    lineageId: "craft",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2178],
    commits: ["5fe32130"],
    parentIds: ["custom-rail-town-polish"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "settings",
    action: {
      kind: "route",
      pathSuffix: "/settings/general",
      labelKey: "actionOpenGeneralSettings",
    },
  },
  {
    id: "account-isolation-v014",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2188],
    commits: ["437d790c"],
    parentIds: ["privacy-airlock-magpie"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    action: {
      kind: "info",
      repoPath: "apps/web/src/features/auth/local-authenticated-state.ts",
      prNumber: 2188,
    },
  },
  {
    id: "favorite-models-v014",
    epochId: "craft",
    lineageId: "sovereignty",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2081],
    commits: ["df7c66e5"],
    parentIds: ["multimodal-hub-hardware-fit-v013"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "paused-follow-ups-v014",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2043, 2087, 2143],
    commits: ["aff7d51d", "e67da4ba", "5ae249b6"],
    parentIds: ["group-threads-steer-calm-ux"],
    platforms: ["web", "desktop"],
    tier: "core",
    recentDelta: true,
    activityModule: "rooms",
    action: {
      kind: "route",
      pathSuffix: "/rooms",
      labelKey: "actionOpenRooms",
    },
  },
  {
    id: "mobile-requests-v014",
    epochId: "craft",
    lineageId: "orchestration",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2051, 2052],
    commits: ["2ce9fcca", "6b4af1f3"],
    parentIds: ["ios-swift-android-local-v011"],
    platforms: ["android", "ios"],
    tier: "core",
    recentDelta: true,
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/phones" },
  },
  {
    id: "mobile-workspace-v014",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "anchor",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2120, 2121, 2122],
    commits: ["b0a50d12", "b16a283c", "a5139349"],
    parentIds: ["ios-swift-android-local-v011"],
    platforms: ["android", "ios"],
    tier: "core",
    recentDelta: true,
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/phones" },
  },
  {
    id: "mobile-outbox-v014",
    epochId: "craft",
    lineageId: "horizon",
    prominence: "milestone",
    status: "released",
    version: "v0.14.0",
    date: "2026-12-25",
    prs: [2049],
    commits: ["74bfe553"],
    parentIds: ["android-hybrid-v2"],
    platforms: ["android"],
    tier: "core",
    recentDelta: true,
    activityModule: "settings",
    action: { kind: "route", pathSuffix: "/settings/phones" },
  },
];

export const NODE_BY_ID: Readonly<Record<string, EvolutionNodeDefinition>> =
  Object.fromEntries(EVOLUTION_NODES.map((node) => [node.id, node]));

export interface CausalClosure {
  readonly ancestors: ReadonlySet<string>;
  readonly descendants: ReadonlySet<string>;
  readonly all: ReadonlySet<string>;
  readonly edgeKeys: ReadonlySet<string>;
}

export function edgeKey(parentId: string, childId: string): string {
  return `${parentId}->${childId}`;
}

/**
 * Computes the complete causal ancestor and descendant sets for a node so the
 * Orbital Strata canvas can illuminate its entire evolutionary trajectory.
 */
export function computeCausalClosure(
  nodeId: string,
  nodes: readonly EvolutionNodeDefinition[] = EVOLUTION_NODES,
): CausalClosure {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const childrenById = new Map<string, string[]>();
  for (const node of nodes) {
    for (const parentId of node.parentIds ?? []) {
      const list = childrenById.get(parentId);
      if (list) list.push(node.id);
      else childrenById.set(parentId, [node.id]);
    }
  }

  const ancestors = new Set<string>();
  const edgeKeys = new Set<string>();
  const upQueue = [nodeId];
  while (upQueue.length > 0) {
    const current = upQueue.pop()!;
    const def = byId.get(current);
    for (const parentId of def?.parentIds ?? []) {
      edgeKeys.add(edgeKey(parentId, current));
      if (!ancestors.has(parentId)) {
        ancestors.add(parentId);
        upQueue.push(parentId);
      }
    }
  }

  const descendants = new Set<string>();
  const downQueue = [nodeId];
  while (downQueue.length > 0) {
    const current = downQueue.pop()!;
    for (const childId of childrenById.get(current) ?? []) {
      edgeKeys.add(edgeKey(current, childId));
      if (!descendants.has(childId)) {
        descendants.add(childId);
        downQueue.push(childId);
      }
    }
  }

  const all = new Set<string>([nodeId, ...ancestors, ...descendants]);
  return { ancestors, descendants, all, edgeKeys };
}

/**
 * Returns direct and transitive ancestors ordered chronologically, then the
 * focused node, then descendants ordered chronologically for the Inspector.
 */
export function buildLineageTrail(
  nodeId: string,
  nodes: readonly EvolutionNodeDefinition[] = EVOLUTION_NODES,
): {
  readonly ancestors: readonly EvolutionNodeDefinition[];
  readonly descendants: readonly EvolutionNodeDefinition[];
} {
  const closure = computeCausalClosure(nodeId, nodes);
  const indexById = new Map(nodes.map((node, index) => [node.id, index]));
  const sortByTimeline = (ids: ReadonlySet<string>) =>
    [...ids]
      .map((id) => NODE_BY_ID[id])
      .filter((item): item is EvolutionNodeDefinition => Boolean(item))
      .sort(
        (left, right) =>
          (indexById.get(left.id) ?? 0) - (indexById.get(right.id) ?? 0),
      );
  return {
    ancestors: sortByTimeline(closure.ancestors),
    descendants: sortByTimeline(closure.descendants),
  };
}
