import type { PrimaryNavItemId } from "@/features/rooms/primary-navigation/primary-nav-registry";

export type ExperimentalNavItemId = PrimaryNavItemId;

export const EXPERIMENTAL_FEATURE_IDS = [
  "living-ui",
  "life-alchemy",
  "tear-off-pinned-cards",
  "live-studio",
  "local-jury",
  "voice-companion-bot-fm",
  "instant-replay",
] as const;

export type ExperimentalFeatureId = (typeof EXPERIMENTAL_FEATURE_IDS)[number];

export type ExperimentalFeatureStage = "preview" | "diagnostic";
export type ExperimentalFeaturePlatform = "web" | "desktop" | "android";

export interface ExperimentalFeatureDefinition {
  readonly id: ExperimentalFeatureId;
  readonly stage: ExperimentalFeatureStage;
  readonly defaultEnabled: false;
  readonly allowInSimpleMode: boolean;
  readonly platforms: readonly ExperimentalFeaturePlatform[];
  /** Tenant-relative path (e.g. `/library/life-alchemy`) for standalone lab routes. */
  readonly routeSuffix?: string;
  /** Primary left-rail navigation ID controlled by this feature, if any. */
  readonly navItemId?: PrimaryNavItemId;
  /** Quick Jump / Command Palette place IDs hidden while this feature is off. */
  readonly jumpPlaceIds?: readonly string[];
}

export const EXPERIMENTAL_FEATURES: readonly ExperimentalFeatureDefinition[] = [
  {
    id: "living-ui",
    stage: "preview",
    defaultEnabled: false,
    allowInSimpleMode: false,
    platforms: ["web", "desktop"],
  },
  {
    id: "life-alchemy",
    stage: "preview",
    defaultEnabled: false,
    allowInSimpleMode: false,
    platforms: ["web", "desktop"],
    routeSuffix: "/library/life-alchemy",
  },
  {
    id: "tear-off-pinned-cards",
    stage: "preview",
    defaultEnabled: false,
    allowInSimpleMode: false,
    platforms: ["web", "desktop", "android"],
    routeSuffix: "/library/pinned-cards",
  },
  {
    id: "live-studio",
    stage: "preview",
    defaultEnabled: false,
    allowInSimpleMode: false,
    platforms: ["web", "desktop"],
    routeSuffix: "/studio",
    navItemId: "studio",
    jumpPlaceIds: ["studio"],
  },
  {
    id: "local-jury",
    stage: "preview",
    defaultEnabled: false,
    allowInSimpleMode: false,
    platforms: ["web", "desktop", "android"],
  },
  {
    id: "voice-companion-bot-fm",
    stage: "preview",
    defaultEnabled: false,
    allowInSimpleMode: false,
    platforms: ["web", "desktop", "android"],
    routeSuffix: "/briefing",
    navItemId: "briefing",
    jumpPlaceIds: ["briefing", "radio"],
  },
  {
    id: "instant-replay",
    stage: "diagnostic",
    defaultEnabled: false,
    allowInSimpleMode: false,
    platforms: ["web", "desktop", "android"],
  },
];

const FEATURE_BY_ID: Readonly<
  Record<ExperimentalFeatureId, ExperimentalFeatureDefinition>
> = Object.fromEntries(
  EXPERIMENTAL_FEATURES.map((feature) => [feature.id, feature]),
) as Record<ExperimentalFeatureId, ExperimentalFeatureDefinition>;

const FEATURE_BY_NAV_ITEM_ID: Readonly<
  Partial<Record<PrimaryNavItemId, ExperimentalFeatureId>>
> = Object.fromEntries(
  EXPERIMENTAL_FEATURES.flatMap((feature) =>
    feature.navItemId ? [[feature.navItemId, feature.id] as const] : [],
  ),
);

const FEATURE_BY_JUMP_PLACE_ID: Readonly<
  Record<string, ExperimentalFeatureId>
> = Object.fromEntries(
  EXPERIMENTAL_FEATURES.flatMap((feature) =>
    (feature.jumpPlaceIds ?? []).map((placeId) => [placeId, feature.id]),
  ),
);

const VALID_FEATURE_ID_SET = new Set<string>(EXPERIMENTAL_FEATURE_IDS);

export function isExperimentalFeatureId(
  value: unknown,
): value is ExperimentalFeatureId {
  return typeof value === "string" && VALID_FEATURE_ID_SET.has(value);
}

export function getExperimentalFeatureDefinition(
  id: ExperimentalFeatureId,
): ExperimentalFeatureDefinition {
  return FEATURE_BY_ID[id];
}

export function experimentalFeatureForNavItem(
  navItemId: PrimaryNavItemId,
): ExperimentalFeatureId | undefined {
  return FEATURE_BY_NAV_ITEM_ID[navItemId];
}

export function experimentalFeatureForJumpPlace(
  placeId: string,
): ExperimentalFeatureId | undefined {
  return FEATURE_BY_JUMP_PLACE_ID[placeId];
}
