import type { DesktopChangelogModule } from "@/features/auth/desktop-update";
import type { ExperimentalFeatureId } from "@/features/labs/experimental-features";

export type { ExperimentalFeatureId };

export const EVOLUTION_ATLAS_SCHEMA_VERSION = 1 as const;

export const EVOLUTION_EPOCH_IDS = [
  "genesis",
  "silicon",
  "airlock",
  "craft",
  "horizon",
] as const;

export type EvolutionEpochId = (typeof EVOLUTION_EPOCH_IDS)[number];

export const EVOLUTION_LINEAGE_IDS = [
  "sovereignty",
  "craft",
  "orchestration",
  "workbench",
  "knowledge",
  "horizon",
] as const;

export type EvolutionLineageId = (typeof EVOLUTION_LINEAGE_IDS)[number];

export type EvolutionNodeStatus = "released" | "on_main" | "horizon";
export type EvolutionNodeProminence = "anchor" | "milestone";
export type EvolutionNodeTier = "core" | "expert" | "labs" | "desktop";
export type EvolutionPlatform = "web" | "desktop" | "android" | "ios";

export type EvolutionActionLabelKey =
  | "actionOpenKnowledgeVaults"
  | "actionOpenModelCheckup"
  | "actionOpenComputers"
  | "actionOpenMyRules"
  | "actionOpenGeneralSettings"
  | "actionOpenPrivacyRouter"
  | "actionOpenRooms"
  | "actionOpenTerminal";

export type EvolutionNodeSecondaryAction =
  | {
      readonly kind: "route";
      readonly pathSuffix: string;
      readonly labelKey: EvolutionActionLabelKey;
    }
  | {
      readonly kind: "terminal";
      readonly labelKey: EvolutionActionLabelKey;
    };

export type EvolutionShortcutHintKey =
  | "shortcutHintDynamicIsland"
  | "shortcutHintQuickPanel"
  | "shortcutHintPointChat";

export type EvolutionHorizonLabelKey = "horizonVersionSpan" | "horizonDateSpan";

export type EvolutionNodeAction =
  | {
      readonly kind: "route";
      /** Tenant-relative path suffix starting with `/` (e.g. `/settings/models`). */
      readonly pathSuffix: string;
      readonly labelKey?: EvolutionActionLabelKey;
    }
  | {
      readonly kind: "terminal";
    }
  | {
      readonly kind: "action-center";
      readonly tab?: "needs-you" | "running";
    }
  | {
      readonly kind: "command-palette";
    }
  | {
      readonly kind: "lab-route";
      readonly featureId: ExperimentalFeatureId;
      readonly pathSuffix: string;
    }
  | {
      readonly kind: "desktop-shortcut";
      readonly shortcutHintKey: EvolutionShortcutHintKey;
      readonly fallbackPathSuffix?: string;
    }
  | {
      readonly kind: "helpers";
    }
  | {
      readonly kind: "external-pr";
      readonly prNumber: number;
    }
  | {
      readonly kind: "info";
      readonly repoPath: string;
      readonly prNumber: number;
    };

export interface GenesisTelemetry {
  readonly upstreamRepo: string;
  readonly forkRepo: string;
  readonly upstreamOriginTag: string;
  readonly upstreamOriginDate: string;
  readonly forkBaseCommit: string;
  readonly forkBaseDate: string;
  readonly firstForkPr: number;
  readonly firstForkCommit: string;
  readonly firstForkDate: string;
  readonly latestReleaseTag: string;
  readonly latestReleaseDate: string;
  readonly forkExclusiveCommits: number;
  readonly formalReleases: number;
  readonly upstreamSyncs: number;
  readonly evolutionDays: number;
  readonly mergedPrs: number;
}

export interface EvolutionEpochDefinition {
  readonly id: EvolutionEpochId;
  readonly numeral: string;
  readonly versionSpan: string;
  readonly versionSpanKey?: EvolutionHorizonLabelKey;
  readonly dateSpan: string;
  readonly dateSpanKey?: EvolutionHorizonLabelKey;
  readonly isHorizon?: boolean;
}

export interface EvolutionLineageDefinition {
  readonly id: EvolutionLineageId;
  readonly shortcutKey: string;
  readonly swatchFamily:
    | "lake"
    | "sun"
    | "bluebell"
    | "rain"
    | "acorn"
    | "lavender";
  readonly svgStrokeVar: string;
}

export interface EvolutionNodeDefinition {
  readonly id: string;
  readonly epochId: EvolutionEpochId;
  readonly lineageId: EvolutionLineageId;
  readonly prominence: EvolutionNodeProminence;
  readonly status: EvolutionNodeStatus;
  readonly version: string;
  readonly date: string;
  readonly dateKey?: EvolutionHorizonLabelKey;
  readonly prs: readonly number[];
  readonly commits: readonly string[];
  readonly parentIds?: readonly string[];
  readonly platforms: readonly EvolutionPlatform[];
  readonly tier: EvolutionNodeTier;
  readonly recentDelta?: boolean;
  readonly labFeatureId?: ExperimentalFeatureId;
  readonly activityModule?: DesktopChangelogModule;
  readonly action: EvolutionNodeAction;
  readonly secondaryAction?: EvolutionNodeSecondaryAction;
}

export interface FormalSpineRelease {
  readonly label: string;
  readonly epochId: EvolutionEpochId;
  /** Semantic minor-series tag matched by parsed `(major, minor)` integers (e.g. `"v0.1"` matches `v0.1.0` / `v0.1.2`, never `v0.10.0`). */
  readonly versionMatch?: string;
  /** Preferred milestone node focused when clicking this spine tick. */
  readonly focusNodeId?: string;
}
