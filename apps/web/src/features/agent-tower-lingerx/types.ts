import type {
  LiveStudioAgentEntry,
  LiveStudioHandoffEdge,
  StudioAgentState,
  StudioLighting,
} from "@/features/live-studio/types";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";

export type TowerViewMode = "3d" | "2d";

export type TowerScalePreference = "auto" | "loft" | "tower";

export type ResolvedTowerScale = "loft" | "tower";

export type TowerThemePreference = "auto" | "loft" | "oak" | "midnight";

export type ResolvedTowerTheme = "loft" | "oak" | "midnight";

export type TowerFloorKind = "basement" | "lobby" | "office" | "rooftop";

export type TowerZoneKind =
  | "desk"
  | "conference"
  | "coffee"
  | "vinyl"
  | "arcade"
  | "lounge"
  | "rooftop"
  | "basement"
  | "stairs"
  | "elevator";

export type ToySpecies =
  | "another_me"
  | "cat"
  | "bear"
  | "bunny"
  | "shiba"
  | "owl"
  | "capybara"
  | "panda"
  | "fox"
  | "penguin"
  | "robot"
  | "frog"
  | "astro";

export interface TowerEngineVisual {
  readonly id: TeamHubLocalRuntimeType | "another_me" | "default";
  readonly label: string;
  readonly accentHex: string;
  readonly trimHex: string;
  readonly badgeGlyph: string;
}

export interface TowerPoint2D {
  readonly x: number;
  readonly z: number;
}

export interface TowerPoint3D {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface TowerColliderRect {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface TowerDeskSlot {
  readonly id: string;
  readonly floorId: string;
  readonly slotIndex: number;
  readonly isHero: boolean;
  readonly deskPosition: TowerPoint2D;
  readonly seatPosition: TowerPoint2D;
  readonly facingYaw: number;
}

export interface TowerConferenceSeat {
  readonly seatIndex: number;
  readonly position: TowerPoint2D;
  readonly facingYaw: number;
}

export interface TowerZoneAnchor {
  readonly kind: TowerZoneKind;
  readonly floorId: string;
  readonly position: TowerPoint2D;
  readonly facingYaw: number;
}

export interface TowerFloorPlan {
  readonly id: string;
  readonly label: string;
  readonly kind: TowerFloorKind;
  readonly levelIndex: number;
  readonly yBase: number;
  readonly height: number;
  readonly width: number;
  readonly depth: number;
  readonly deskSlots: readonly TowerDeskSlot[];
  readonly conferenceSeats: readonly TowerConferenceSeat[];
  readonly breakSpots: readonly TowerZoneAnchor[];
  readonly transitAnchor: TowerPoint2D;
  readonly colliders: readonly TowerColliderRect[];
}

export interface TowerAgentRecord {
  readonly actorId: string;
  readonly displayName: string;
  readonly role: string;
  readonly isAnotherMe: boolean;
  readonly state: StudioAgentState;
  readonly activityLabel: string | null;
  readonly everydayActivityLabel: string | null;
  readonly roomId: string | null;
  readonly directRoomId: string | null;
  readonly roomName: string | null;
  readonly isGroupRoom: boolean;
  readonly decisionId: string | null;
  readonly workItemId: string | null;
  readonly errorStreak: number;
  readonly compacting: boolean;
  readonly quotaResetAt: string | null;
  readonly contextOccupancyPct: number | null;
  readonly contextWindowTokens: number | null;
  readonly runtimeType: TeamHubLocalRuntimeType | null;
  readonly engineVisual: TowerEngineVisual;
  readonly species: ToySpecies;
  readonly updatedAt: string;
  readonly studioEntry: LiveStudioAgentEntry;
}

export interface TowerMeetingGroup {
  readonly roomId: string;
  readonly roomName: string | null;
  readonly participantIds: readonly string[];
  readonly participantNames: readonly string[];
}

export interface TowerAgentPlacement {
  readonly actorId: string;
  readonly homeFloorId: string;
  readonly homeDeskId: string;
  readonly homePosition: TowerPoint2D;
  readonly homeFacingYaw: number;
  readonly activeFloorId: string;
  readonly activeZone: TowerZoneKind;
  readonly activePosition: TowerPoint2D;
  readonly activeFacingYaw: number;
  readonly meetingSeatIndex: number | null;
}

export interface TowerRouteStep {
  readonly floorId: string;
  readonly kind: "walk" | "stairs" | "elevator";
  readonly from: TowerPoint3D;
  readonly to: TowerPoint3D;
}

export interface TowerSpatialPlan {
  readonly scale: ResolvedTowerScale;
  readonly floors: readonly TowerFloorPlan[];
  readonly floorById: ReadonlyMap<string, TowerFloorPlan>;
  readonly placements: ReadonlyMap<string, TowerAgentPlacement>;
  readonly activeMeeting: TowerMeetingGroup | null;
  readonly totalHeight: number;
  readonly footprintWidth: number;
  readonly footprintDepth: number;
  readonly elevatorX: number;
  readonly elevatorZ: number;
}

export interface TowerBasementEverydaySummary {
  readonly online: boolean;
  readonly loadedModelCount: number;
  readonly activeAutomationCount: number;
  readonly computerName: string | null;
}

export interface TowerBasementEngineeringSummary {
  readonly online: boolean;
  readonly computerId: string | null;
  readonly computerName: string | null;
  readonly chipName: string | null;
  readonly loadedModels: readonly string[];
  readonly activeSlots: number | null;
  readonly decodeTokS: number | null;
  readonly kvCacheUsedPct: number | null;
  readonly gpuUtilizationPct: number | null;
  readonly memoryUsedGb: number | null;
  readonly memoryTotalGb: number | null;
  readonly activeAutomationCount: number;
}

export interface TowerViewModel {
  readonly agents: readonly TowerAgentRecord[];
  readonly handoffEdges: readonly LiveStudioHandoffEdge[];
  readonly lighting: StudioLighting;
  readonly isNightQuotaWait: boolean;
  readonly quotaResetAt: string | null;
  readonly activeMeeting: TowerMeetingGroup | null;
  readonly isEmpty: boolean;
  readonly counts: {
    readonly total: number;
    readonly working: number;
    readonly needsYou: number;
    readonly lookAround: number;
    readonly error: number;
    readonly waitingQuota: number;
    readonly done: number;
    readonly idle: number;
  };
  readonly basementEveryday: TowerBasementEverydaySummary;
  readonly basementEngineering: TowerBasementEngineeringSummary;
}

export interface ProjectedAgentBadge {
  readonly actorId: string;
  readonly floorId: string;
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
  readonly dimmed: boolean;
}

export type TowerInteractiveSelection =
  | { readonly kind: "agent"; readonly actorId: string }
  | { readonly kind: "conference" }
  | { readonly kind: "basement" };
