import type {
  LiveStudioAgentEntry,
  LiveStudioHandoffEdge,
  LiveStudioSnapshotResponse,
  StudioAgentState,
  StudioLighting,
} from "@/features/live-studio/types";
import { appNames } from "@/features/local-computer/runtime-app-names";
import { isLocalRuntimeType } from "@/features/local-computer/runtime-logo";
import type { LocalModelsView } from "@/features/local-models/local-models-queries";
import type { SystemTelemetryView } from "@/features/system-monitor/system-monitor-queries";
import type {
  TeamHubAnotherMe,
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import { detectActiveMeetingGroup, fnv1a32 } from "./plan";
import type {
  TowerAgentRecord,
  TowerBasementEngineeringSummary,
  TowerBasementEverydaySummary,
  TowerEngineVisual,
  TowerViewModel,
  ToySpecies,
} from "./types";

const CUSTOM_SPECIES: readonly ToySpecies[] = [
  "cat",
  "bear",
  "bunny",
  "shiba",
  "owl",
  "capybara",
  "panda",
  "fox",
  "penguin",
  "robot",
  "frog",
  "astro",
];

/**
 * Signature visual palette & badge glyphs covering all 9 official Harness
 * Runtimes from PR #2199 plus Another Me and a clean studio default.
 */
export const TOWER_ENGINE_VISUALS: Readonly<
  Record<TeamHubLocalRuntimeType | "another_me" | "default", TowerEngineVisual>
> = {
  antigravity: {
    id: "antigravity",
    label: appNames.antigravity,
    accentHex: "#3186FF",
    trimHex: "#FBBC04",
    badgeGlyph: "AG",
  },
  claude: {
    id: "claude",
    label: appNames.claude,
    accentHex: "#D97757",
    trimHex: "#F4C2A6",
    badgeGlyph: "CL",
  },
  codex: {
    id: "codex",
    label: appNames.codex,
    accentHex: "#2F6F5E",
    trimHex: "#9ED9C4",
    badgeGlyph: "CX",
  },
  cursor: {
    id: "cursor",
    label: appNames.cursor,
    accentHex: "#4B5563",
    trimHex: "#CBD5E1",
    badgeGlyph: "CR",
  },
  dsh: {
    id: "dsh",
    label: appNames.dsh,
    accentHex: "#4D6BFE",
    trimHex: "#B4C5FF",
    badgeGlyph: "DS",
  },
  gemini: {
    id: "gemini",
    label: appNames.gemini,
    accentHex: "#5B7CFA",
    trimHex: "#C7A7F5",
    badgeGlyph: "GM",
  },
  hermes: {
    id: "hermes",
    label: appNames.hermes,
    accentHex: "#E5931E",
    trimHex: "#FDE2A8",
    badgeGlyph: "HM",
  },
  opencode: {
    id: "opencode",
    label: appNames.opencode,
    accentHex: "#475569",
    trimHex: "#94A3B8",
    badgeGlyph: "OC",
  },
  pi: {
    id: "pi",
    label: appNames.pi,
    accentHex: "#8B5A3C",
    trimHex: "#E5C1A0",
    badgeGlyph: "PI",
  },
  another_me: {
    id: "another_me",
    label: "Another Me",
    accentHex: "#C98A3D",
    trimHex: "#F5DFB8",
    badgeGlyph: "AM",
  },
  default: {
    id: "default",
    label: "",
    accentHex: "#6B7C6E",
    trimHex: "#CAD8CC",
    badgeGlyph: "ST",
  },
};

/**
 * Detects developer jargon (including underscore/compound identifiers and
 * Chinese engineering terms encoded via Unicode escapes to satisfy the
 * English-only source rule) that must never leak into Everyday Mode labels.
 */
const DEV_JARGON_PATTERN =
  /(?<![a-z])(?:git|worktree|daemon|project|repo|repository|omlx|kv[\s_-]?cache|pid|sse|harness|work[\s_-]?item|compacting|tok\/s|gpu|webgl2?|fps|telemetry|api|cli)(?![a-z])|(?:\u5b88\u62a4\u8fdb\u7a0b|\u5de5\u4f5c\u6811|\u4ee3\u7801\u4ed3\u5e93|\u4ed3\u5e93|\u9065\u6d4b|\u4e0a\u4e0b\u6587\u538b\u7f29|\u663e\u5361|\u7b97\u529b\u69fd\u4f4d)/iu;

export function containsDeveloperJargon(
  text: string | null | undefined,
): boolean {
  if (!text) return false;
  return DEV_JARGON_PATTERN.test(text);
}

/**
 * Returns the original activity text only if it is friendly for Everyday Mode;
 * otherwise returns `null` so callers render a calm, localized fallback.
 */
export function sanitizeEverydayActivity(
  raw: string | null | undefined,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (containsDeveloperJargon(trimmed)) {
    return null;
  }
  return trimmed;
}

export function resolveSpeciesForAgent(
  actorId: string,
  avatarKey: string | null | undefined,
  isAnotherMe: boolean,
): ToySpecies {
  if (isAnotherMe) return "another_me";
  const normalized = (avatarKey ?? "").toLowerCase();
  if (normalized.includes("bear") || normalized.includes("polar"))
    return "bear";
  if (normalized.includes("fox")) return "fox";
  if (normalized.includes("frog")) return "frog";
  if (normalized.includes("owl") || normalized.includes("kiwi")) return "owl";
  if (normalized.includes("pelican") || normalized.includes("penguin"))
    return "penguin";
  if (normalized.includes("cat") || normalized.includes("panther"))
    return "cat";
  if (normalized.includes("rabbit") || normalized.includes("cotton"))
    return "bunny";
  if (normalized.includes("panda")) return "panda";
  if (normalized.includes("capybara")) return "capybara";
  return CUSTOM_SPECIES[fnv1a32(actorId) % CUSTOM_SPECIES.length]!;
}

function extractRuntimeType(
  agent: TeamHubTenantAgent | undefined,
): TeamHubLocalRuntimeType | null {
  const runtime = agent?.runtime as
    | {
        readonly placement?: { readonly runtime_type?: string | null };
        readonly runtime_type?: string | null;
      }
    | undefined;
  const candidate =
    runtime?.placement?.runtime_type ?? runtime?.runtime_type ?? null;
  if (typeof candidate === "string" && isLocalRuntimeType(candidate)) {
    return candidate;
  }
  return null;
}

function normalizeAgentState(raw: string | null | undefined): StudioAgentState {
  switch (raw) {
    case "needs_you":
    case "working":
    case "look_around":
    case "error":
    case "waiting_quota":
    case "done":
    case "idle":
      return raw;
    default:
      return "idle";
  }
}

export interface BuildTowerViewModelInput {
  readonly snapshot?: LiveStudioSnapshotResponse | null;
  readonly tenantAgents?: readonly TeamHubTenantAgent[] | null;
  readonly anotherMe?: TeamHubAnotherMe | null;
  readonly rooms?: readonly TeamHubRoomListItem[] | null;
  readonly localComputers?: TeamHubLocalComputerPage["items"] | null;
  readonly localModels?: LocalModelsView | null;
  readonly systemTelemetry?: SystemTelemetryView | null;
  readonly routines?: readonly TeamHubRoutine[] | null;
}

export function mergeBasementTelemetry(
  baseEveryday: TowerBasementEverydaySummary,
  baseEngineering: TowerBasementEngineeringSummary,
  systemTelemetry?: SystemTelemetryView | null,
): {
  readonly everyday: TowerBasementEverydaySummary;
  readonly engineering: TowerBasementEngineeringSummary;
} {
  if (!systemTelemetry) {
    return { everyday: baseEveryday, engineering: baseEngineering };
  }
  const telemetrySnap = systemTelemetry.telemetry;
  const loadedFromTelemetry = (
    telemetrySnap?.inference?.loaded_models ?? []
  ).map((item) => item.name || item.id);
  const loadedModels = [
    ...new Set([...loadedFromTelemetry, ...baseEngineering.loadedModels]),
  ].filter(Boolean);
  const online = Boolean(
    baseEveryday.online || systemTelemetry.online || loadedModels.length > 0,
  );
  const memUsedBytes = telemetrySnap?.hardware?.memory?.used_bytes;
  const memTotalBytes = telemetrySnap?.hardware?.memory?.total_bytes;

  return {
    everyday: {
      ...baseEveryday,
      online,
      loadedModelCount: loadedModels.length,
    },
    engineering: {
      ...baseEngineering,
      online,
      chipName: telemetrySnap?.hardware?.chip_name ?? baseEngineering.chipName,
      loadedModels,
      activeSlots:
        typeof telemetrySnap?.inference?.active_slots === "number"
          ? telemetrySnap.inference.active_slots
          : baseEngineering.activeSlots,
      decodeTokS:
        typeof telemetrySnap?.inference?.decode_tok_s === "number"
          ? telemetrySnap.inference.decode_tok_s
          : baseEngineering.decodeTokS,
      kvCacheUsedPct:
        typeof telemetrySnap?.inference?.kv_cache_used_pct === "number"
          ? telemetrySnap.inference.kv_cache_used_pct
          : baseEngineering.kvCacheUsedPct,
      gpuUtilizationPct:
        typeof telemetrySnap?.hardware?.gpu?.util_pct === "number"
          ? telemetrySnap.hardware.gpu.util_pct
          : baseEngineering.gpuUtilizationPct,
      memoryUsedGb:
        typeof memUsedBytes === "number" && memUsedBytes > 0
          ? Math.round((memUsedBytes / 1024 ** 3) * 10) / 10
          : baseEngineering.memoryUsedGb,
      memoryTotalGb:
        typeof memTotalBytes === "number" && memTotalBytes > 0
          ? Math.round((memTotalBytes / 1024 ** 3) * 10) / 10
          : baseEngineering.memoryTotalGb,
    },
  };
}

export function buildTowerViewModel(
  input: BuildTowerViewModelInput,
): TowerViewModel {
  const snapshotAgents = Array.isArray(input.snapshot?.agents)
    ? input.snapshot.agents.filter(
        (entry): entry is LiveStudioAgentEntry =>
          Boolean(entry) && typeof entry === "object",
      )
    : [];
  const handoffEdges = Array.isArray(input.snapshot?.handoff_edges)
    ? input.snapshot.handoff_edges.filter(
        (edge): edge is LiveStudioHandoffEdge =>
          Boolean(edge) && typeof edge === "object",
      )
    : [];

  const tenantAgentByActor = new Map<string, TeamHubTenantAgent>();
  for (const agent of input.tenantAgents ?? []) {
    if (agent?.actor?.id) {
      tenantAgentByActor.set(agent.actor.id, agent);
    }
  }

  const roomById = new Map<string, TeamHubRoomListItem>();
  for (const room of input.rooms ?? []) {
    if (room?.id) {
      roomById.set(room.id, room);
    }
  }

  const anotherMeActorId = input.anotherMe?.agent_actor_id ?? null;
  const anotherMeRoomId = input.anotherMe?.room_id ?? null;

  const agents: TowerAgentRecord[] = snapshotAgents.map((entry) => {
    const reg = tenantAgentByActor.get(entry.actor_id);
    const isAnotherMe =
      entry.actor_id === anotherMeActorId ||
      reg?.agent_type === "anotherme" ||
      entry.display_name.trim().toLowerCase() === "another me";
    const runtimeType = extractRuntimeType(reg);
    const engineVisual = isAnotherMe
      ? TOWER_ENGINE_VISUALS.another_me
      : runtimeType
        ? TOWER_ENGINE_VISUALS[runtimeType]
        : TOWER_ENGINE_VISUALS.default;
    const state = normalizeAgentState(entry.state);
    const room = entry.room_id ? roomById.get(entry.room_id) : undefined;
    const isArchived = Boolean(room?.archived_at);
    const isGroupRoom = Boolean(room && !isArchived && room.kind === "room");
    const directRoomId =
      (isAnotherMe ? anotherMeRoomId : null) ??
      (reg as { readonly direct_room_id?: string | null } | undefined)
        ?.direct_room_id ??
      entry.room_id ??
      null;

    const activityLabel = entry.activity_label?.trim() || null;

    return {
      actorId: entry.actor_id,
      displayName: entry.display_name || reg?.actor?.display_name || "",
      role: entry.role || reg?.description || "",
      isAnotherMe,
      state,
      activityLabel,
      everydayActivityLabel: sanitizeEverydayActivity(activityLabel),
      roomId: entry.room_id ?? null,
      directRoomId,
      roomName: room?.name ?? null,
      isGroupRoom,
      decisionId: entry.decision_id ?? null,
      workItemId: entry.work_item_id ?? null,
      errorStreak: Number.isFinite(entry.error_streak) ? entry.error_streak : 0,
      compacting: Boolean(entry.compacting),
      quotaResetAt: entry.quota_reset_at ?? null,
      contextOccupancyPct:
        typeof entry.context_occupancy_pct === "number"
          ? entry.context_occupancy_pct
          : null,
      contextWindowTokens:
        typeof entry.context_window === "number" ? entry.context_window : null,
      runtimeType,
      engineVisual,
      species: resolveSpeciesForAgent(
        entry.actor_id,
        entry.avatar_key,
        isAnotherMe,
      ),
      updatedAt: entry.updated_at || "",
      studioEntry: entry,
    };
  });

  const counts = {
    total: agents.length,
    working: 0,
    needsYou: 0,
    lookAround: 0,
    error: 0,
    waitingQuota: 0,
    done: 0,
    idle: 0,
  };
  for (const agent of agents) {
    switch (agent.state) {
      case "working":
        counts.working += 1;
        break;
      case "needs_you":
        counts.needsYou += 1;
        break;
      case "look_around":
        counts.lookAround += 1;
        break;
      case "error":
        counts.error += 1;
        break;
      case "waiting_quota":
        counts.waitingQuota += 1;
        break;
      case "done":
        counts.done += 1;
        break;
      case "idle":
        counts.idle += 1;
        break;
    }
  }

  const lighting: StudioLighting = input.snapshot?.studio_lighting ?? "day";
  const activeMeeting = detectActiveMeetingGroup(agents, handoffEdges);

  // B1 Energy / Compute Room summaries
  const computers = input.localComputers ?? [];
  const onlineComputer =
    computers.find((comp) => comp.status === "online") ?? computers[0] ?? null;

  const loadedFromModels = (input.localModels?.models ?? [])
    .filter((item) => item?.model?.state === "loaded")
    .map((item) => item.model.name || item.model.id)
    .filter(Boolean);

  const activeAutomationCount = (input.routines ?? []).filter(
    (routine) => routine.enabled !== false,
  ).length;

  const baseOnline = Boolean(
    onlineComputer?.status === "online" || loadedFromModels.length > 0,
  );

  const baseEveryday: TowerBasementEverydaySummary = {
    online: baseOnline,
    loadedModelCount: loadedFromModels.length,
    activeAutomationCount,
    computerName: onlineComputer?.display_name ?? null,
  };

  const baseEngineering: TowerBasementEngineeringSummary = {
    online: baseOnline,
    computerId: onlineComputer?.computer_id ?? null,
    computerName: onlineComputer?.display_name ?? null,
    chipName: null,
    loadedModels: loadedFromModels,
    activeSlots: null,
    decodeTokS: null,
    kvCacheUsedPct: null,
    gpuUtilizationPct: null,
    memoryUsedGb: null,
    memoryTotalGb: null,
    activeAutomationCount,
  };

  const { everyday: basementEveryday, engineering: basementEngineering } =
    mergeBasementTelemetry(
      baseEveryday,
      baseEngineering,
      input.systemTelemetry,
    );

  return {
    agents,
    handoffEdges,
    lighting,
    isNightQuotaWait: lighting === "night_quota_wait",
    quotaResetAt: input.snapshot?.quota_reset_at ?? null,
    activeMeeting,
    isEmpty: agents.length === 0,
    counts,
    basementEveryday,
    basementEngineering,
  };
}
