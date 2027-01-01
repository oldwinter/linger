import type { LiveStudioAgentEntry } from "@/features/live-studio/types";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubAnotherMe,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import {
  dashboardDisplayColumnFor,
  isResolvableWorkItem,
} from "../work-item-transitions";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

export type FactoryColumnId = "todo" | "working" | "ready" | "shipped";

export const FACTORY_COLUMN_ORDER: readonly FactoryColumnId[] = [
  "todo",
  "working",
  "ready",
  "shipped",
];

export type FactoryMascotTone =
  | "grape"
  | "peach"
  | "berry"
  | "taffy"
  | "lemon"
  | "atlas"
  | "mocha"
  | "cherry"
  | "nova"
  | "echo"
  | "biscuit"
  | "pebble"
  | "lead";

export type FactoryMascotShape =
  | "blob"
  | "bean"
  | "cube"
  | "octo"
  | "star"
  | "drop"
  | "cloud"
  | "hex"
  | "ghost";

export type FactoryMascotAccessory =
  | "crown"
  | "shades"
  | "cap"
  | "bow"
  | "tuft"
  | "leaf"
  | "antenna"
  | "halo"
  | "none"
  | "loupe"
  | "glasses";

export type FactoryTagTone =
  | "feature"
  | "bug"
  | "speed"
  | "safety"
  | "design"
  | "infra";

export interface FactoryMascotPersona {
  readonly acc: FactoryMascotAccessory;
  readonly darkEyes?: boolean;
  readonly harness: string;
  readonly id: string;
  readonly name: string;
  readonly role: "builder" | "reviewer" | "lead";
  readonly shape: FactoryMascotShape;
  readonly tone: FactoryMascotTone;
}

export interface FactoryCrewSlotState {
  readonly cardId: string | null;
  readonly persona: FactoryMascotPersona;
  readonly progress: number;
  readonly status: "idle" | "flying" | "working" | "reviewing" | "returning";
  readonly ticketNum: number | null;
}

export interface FactoryCardView {
  readonly addLines: number;
  readonly agentId: string | null;
  readonly approvable: boolean;
  readonly col: FactoryColumnId;
  readonly delLines: number;
  readonly freshShipped: boolean;
  readonly id: string;
  readonly inFlight: boolean;
  readonly justSpawned: boolean;
  readonly num: number;
  readonly originRoomLabel?: string;
  readonly placeholder: boolean;
  readonly progress: number;
  readonly reviewerId: string | null;
  readonly reviewing: boolean;
  readonly shippedAt: string;
  readonly statusText: string;
  readonly statusTone: "muted" | "mono" | "pass" | "warning";
  readonly tagLabel: string;
  readonly tagTone: FactoryTagTone;
  readonly title: string;
  readonly waitingForApproval: boolean;
  readonly workItem?: TeamHubWorkItem;
}

export interface FactoryHourlyBucket {
  readonly agent: number;
  readonly you: number;
}

export interface FactoryBoardSnapshot {
  readonly approvableReadyCount: number;
  readonly cardsById: ReadonlyMap<string, FactoryCardView>;
  readonly columns: Readonly<
    Record<FactoryColumnId, readonly FactoryCardView[]>
  >;
  readonly crew: readonly FactoryCrewSlotState[];
  readonly currentHour: number;
  readonly hourly: readonly FactoryHourlyBucket[];
  readonly lead: FactoryMascotPersona;
  readonly readyCount: number;
  readonly shippedTotal: number;
  readonly workingCount: number;
}

export const LEAD_MASCOT_PERSONA: FactoryMascotPersona = {
  acc: "antenna",
  harness: "Lead",
  id: "zoe",
  name: "Zoe",
  role: "lead",
  shape: "blob",
  tone: "lead",
};

export const DEMO_CREW_PERSONAS: readonly FactoryMascotPersona[] = [
  {
    acc: "crown",
    harness: "Claude",
    id: "grape",
    name: "Grape",
    role: "builder",
    shape: "blob",
    tone: "grape",
  },
  {
    acc: "shades",
    harness: "Codex",
    id: "peach",
    name: "Peach",
    role: "builder",
    shape: "bean",
    tone: "peach",
  },
  {
    acc: "cap",
    harness: "Claude",
    id: "berry",
    name: "Berry",
    role: "builder",
    shape: "cube",
    tone: "berry",
  },
  {
    acc: "bow",
    harness: "Agy",
    id: "taffy",
    name: "Taffy",
    role: "builder",
    shape: "octo",
    tone: "taffy",
  },
  {
    acc: "tuft",
    harness: "Gemini",
    id: "lemon",
    name: "Lemon",
    role: "builder",
    shape: "star",
    tone: "lemon",
  },
  {
    acc: "leaf",
    harness: "Agy",
    id: "atlas",
    name: "Atlas",
    role: "builder",
    shape: "drop",
    tone: "atlas",
  },
  {
    acc: "cap",
    harness: "Codex",
    id: "mocha",
    name: "Mocha",
    role: "builder",
    shape: "cloud",
    tone: "mocha",
  },
  {
    acc: "antenna",
    harness: "Claude",
    id: "cherry",
    name: "Cherry",
    role: "builder",
    shape: "cube",
    tone: "cherry",
  },
  {
    acc: "halo",
    harness: "Gemini",
    id: "nova",
    name: "Nova",
    role: "builder",
    shape: "hex",
    tone: "nova",
  },
  {
    acc: "none",
    harness: "Codex",
    id: "echo",
    name: "Echo",
    role: "builder",
    shape: "ghost",
    tone: "echo",
  },
  {
    acc: "loupe",
    darkEyes: true,
    harness: "Review",
    id: "biscuit",
    name: "Biscuit",
    role: "reviewer",
    shape: "blob",
    tone: "biscuit",
  },
  {
    acc: "glasses",
    harness: "Review",
    id: "pebble",
    name: "Pebble",
    role: "reviewer",
    shape: "ghost",
    tone: "pebble",
  },
];

function hashSeed(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/**
 * Deterministically assigns a soft-3D mascot silhouette & tone to a real
 * workspace Agent so every Agent keeps a stable identity across refreshes.
 */
export function personaForWorkspaceAgent({
  harness,
  id,
  name,
  role = "builder",
  usedTemplateIndices,
}: {
  harness: string;
  id: string;
  name: string;
  role?: "builder" | "reviewer" | "lead";
  usedTemplateIndices?: Set<number>;
}): FactoryMascotPersona {
  if (role === "lead") {
    return {
      ...LEAD_MASCOT_PERSONA,
      harness,
      id,
      name,
    };
  }
  const total = DEMO_CREW_PERSONAS.length;
  let idx = hashSeed(id || name) % total;
  if (usedTemplateIndices && usedTemplateIndices.size < total) {
    for (let step = 0; step < total; step += 1) {
      const candidate = (idx + step) % total;
      if (!usedTemplateIndices.has(candidate)) {
        idx = candidate;
        break;
      }
    }
    usedTemplateIndices.add(idx);
  }
  const template = DEMO_CREW_PERSONAS[idx]!;
  return {
    ...template,
    harness,
    id,
    name,
    role,
  };
}

/**
 * Maps a real TeamHub Work Item into one of the four Software Factory columns
 * using the canonical `dashboardDisplayColumnFor` semantics. Closed items
 * (`not_planned`, `failed`, `duplicate`) return `null` so Shipped reflects
 * genuinely completed deliveries.
 */
export function factoryColumnForWorkItem(
  item: TeamHubWorkItem,
): FactoryColumnId | null {
  const bucket = dashboardDisplayColumnFor(item);
  switch (bucket) {
    case "todo":
      return "todo";
    case "in-progress":
      return "working";
    case "waiting":
      return "ready";
    case "done":
      return "shipped";
    case "closed":
      return null;
  }
}

/**
 * Reports whether a real Work Item in the Factory `Ready` column is permitted
 * to complete through batch Approve, respecting `isResolvableWorkItem` and
 * `isManagedTaskRunning` guards.
 */
export function isFactoryApprovableWorkItem(item: TeamHubWorkItem): boolean {
  return (
    factoryColumnForWorkItem(item) === "ready" && isResolvableWorkItem(item)
  );
}

function runtimeHarnessLabel(agent: TeamHubTenantAgent): string {
  const runtimeType = agent.runtime?.placement?.runtime_type;
  if (runtimeType === "claude") return "Claude";
  if (runtimeType === "codex") return "Codex";
  if (runtimeType === "gemini") return "Gemini";
  if (runtimeType === "antigravity") return "Agy";
  if (runtimeType === "pi") return "Pi";
  if (agent.agent_type === "anotherme") return "Lead";
  if (agent.runtime?.placement?.type === "local") return "Local";
  return "Cloud";
}

function formatClockHHMM(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return "--:--";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function tagForWorkItem(
  item: TeamHubWorkItem,
  t: Translate,
): { label: string; tone: FactoryTagTone } {
  if (item.priority === "urgent") {
    return { label: t(fm.tagBug), tone: "bug" };
  }
  if (item.priority === "high") {
    return { label: t(fm.tagSpeed), tone: "speed" };
  }
  if (item.kind === "task") {
    return { label: t(fm.tagTask), tone: "feature" };
  }
  return { label: t(fm.tagIssue), tone: "infra" };
}

/**
 * Buckets real Work Item activity across the last 24 hours into 24 hourly bars
 * split between Agent-driven and Human-driven card updates.
 */
export function computeHourlyMovedBuckets(
  items: readonly TeamHubWorkItem[],
  now: Date = new Date(),
): readonly FactoryHourlyBucket[] {
  const buckets = Array.from({ length: 24 }, () => ({ agent: 0, you: 0 }));
  const nowMs = now.getTime();
  const cutoffMs = nowMs - 24 * 60 * 60 * 1000;

  for (const item of items) {
    const updatedMs = Date.parse(item.updated_at);
    if (
      !Number.isFinite(updatedMs) ||
      updatedMs < cutoffMs ||
      updatedMs > nowMs + 60_000
    ) {
      continue;
    }
    const hour = new Date(updatedMs).getHours();
    const slot = buckets[hour];
    if (!slot) continue;
    const isAgentDriven =
      item.updated_by?.kind === "agent" ||
      Boolean(item.task_execution) ||
      item.assignees.some((assignment) => assignment.actor.kind === "agent");
    if (isAgentDriven) {
      slot.agent += 1;
    } else {
      slot.you += 1;
    }
  }
  return buckets;
}

/** Builds a live Software Factory view snapshot strictly from real TeamHub data. */
export function buildLiveFactorySnapshot({
  anotherMe,
  freshShippedIds,
  inFlightIds,
  items,
  now = new Date(),
  originRoomLabel,
  studioAgents = [],
  t,
  tenantAgents = [],
}: {
  anotherMe?: TeamHubAnotherMe;
  freshShippedIds?: ReadonlySet<string>;
  inFlightIds?: ReadonlySet<string>;
  items: readonly TeamHubWorkItem[];
  now?: Date;
  originRoomLabel: (item: TeamHubWorkItem) => string;
  studioAgents?: readonly LiveStudioAgentEntry[];
  t: Translate;
  tenantAgents?: readonly TeamHubTenantAgent[];
}): FactoryBoardSnapshot {
  const studioByActorId = new Map<string, LiveStudioAgentEntry>(
    studioAgents.map((entry) => [entry.actor_id, entry] as const),
  );

  const anotherMeActorId = anotherMe?.agent_actor_id;
  const anotherMeAgent = anotherMeActorId
    ? tenantAgents.find((agent) => agent.actor.id === anotherMeActorId)
    : tenantAgents.find((agent) => agent.agent_type === "anotherme");
  const anotherMeStudio = anotherMeActorId
    ? studioByActorId.get(anotherMeActorId)
    : undefined;

  const lead: FactoryMascotPersona = anotherMeAgent
    ? personaForWorkspaceAgent({
        harness: t(fm.leadRoleBadge),
        id: anotherMeAgent.actor.id,
        name: actorDisplayName(anotherMeAgent.actor, t),
        role: "lead",
      })
    : anotherMeStudio
      ? personaForWorkspaceAgent({
          harness: t(fm.leadRoleBadge),
          id: anotherMeStudio.actor_id,
          name: anotherMeStudio.display_name,
          role: "lead",
        })
      : {
          ...LEAD_MASCOT_PERSONA,
          harness: t(fm.leadRoleBadge),
        };

  const crewPersonaById = new Map<string, FactoryMascotPersona>();
  const usedTemplateIndices = new Set<number>();
  for (const agent of tenantAgents) {
    const actor = agent.actor;
    const actorId = actor.id;
    if (actorId === lead.id) continue;
    crewPersonaById.set(
      actorId,
      personaForWorkspaceAgent({
        harness: runtimeHarnessLabel(agent),
        id: actorId,
        name: actorDisplayName(actor, t),
        usedTemplateIndices,
      }),
    );
  }
  for (const entry of studioAgents) {
    if (entry.actor_id === lead.id || crewPersonaById.has(entry.actor_id)) {
      continue;
    }
    crewPersonaById.set(
      entry.actor_id,
      personaForWorkspaceAgent({
        harness: entry.role || "Agent",
        id: entry.actor_id,
        name: entry.display_name,
        usedTemplateIndices,
      }),
    );
  }

  // Also include any agent assignees referenced on visible Work Items.
  for (const item of items) {
    for (const assignment of item.assignees) {
      const actor = assignment.actor;
      if (
        actor.kind !== "agent" ||
        actor.id === lead.id ||
        crewPersonaById.has(actor.id)
      ) {
        continue;
      }
      crewPersonaById.set(
        actor.id,
        personaForWorkspaceAgent({
          harness: "Agent",
          id: actor.id,
          name: actorDisplayName(actor, t),
          usedTemplateIndices,
        }),
      );
    }
  }

  const activeCardByAgent = new Map<
    string,
    {
      cardId: string;
      progress: number;
      status: "working" | "reviewing";
      ticketNum: number;
    }
  >();

  const buckets: Record<FactoryColumnId, FactoryCardView[]> = {
    todo: [],
    working: [],
    ready: [],
    shipped: [],
  };
  const cardsById = new Map<string, FactoryCardView>();

  for (const item of items) {
    const col = factoryColumnForWorkItem(item);
    if (!col) continue;

    const assignedAgent = item.assignees.find(
      (entry) => entry.actor.kind === "agent",
    )?.actor;
    const assignedAgentId =
      assignedAgent && assignedAgent.id !== lead.id
        ? assignedAgent.id
        : assignedAgent
          ? lead.id
          : null;
    const waitingForApproval =
      item.task_execution?.status === "waiting_for_approval";
    const isRunning = item.task_execution?.status === "running";
    const approvable = isFactoryApprovableWorkItem(item);
    const tag = tagForWorkItem(item, t);
    const studioInfo = assignedAgentId
      ? studioByActorId.get(assignedAgentId)
      : undefined;

    let statusText = t(fm.statusNextInLine);
    let statusTone: FactoryCardView["statusTone"] = "muted";
    let progress = 0;
    let reviewing = false;
    let reviewerId: string | null = null;
    let workingAgentId: string | null = null;

    if (col === "working") {
      workingAgentId = assignedAgentId;
      const elapsedRatio = Math.min(
        0.92,
        Math.max(
          0.18,
          ((hashSeed(item.id) % 55) + (isRunning ? 28 : 15)) / 100,
        ),
      );
      progress = isRunning ? elapsedRatio : 0.45;
      statusText = studioInfo?.activity_label
        ? studioInfo.activity_label
        : isRunning
          ? t(fm.statusRunningAgent)
          : t(fm.statusPlanning);
      statusTone = "mono";
      if (workingAgentId && !activeCardByAgent.has(workingAgentId)) {
        activeCardByAgent.set(workingAgentId, {
          cardId: item.id,
          progress,
          status: "working",
          ticketNum: item.number,
        });
      }
    } else if (col === "ready") {
      if (waitingForApproval) {
        statusText = item.wait_reason?.trim() || t(fm.statusWaitingApproval);
        statusTone = "warning";
        reviewing = true;
        reviewerId = assignedAgentId;
        if (reviewerId && !activeCardByAgent.has(reviewerId)) {
          activeCardByAgent.set(reviewerId, {
            cardId: item.id,
            progress: 0.78,
            status: "reviewing",
            ticketNum: item.number,
          });
        }
      } else {
        statusText = item.wait_reason?.trim() || t(fm.statusReadyForReview);
        statusTone = "pass";
      }
    } else if (col === "shipped") {
      const shippedTime = formatClockHHMM(item.updated_at);
      statusText =
        shippedTime === "--:--"
          ? t(fm.statusShipped)
          : t(fm.statusShippedAt, { time: shippedTime });
      statusTone = "pass";
    }

    const card: FactoryCardView = {
      addLines: 0,
      agentId: workingAgentId,
      approvable,
      col,
      delLines: 0,
      freshShipped: Boolean(freshShippedIds?.has(item.id)),
      id: item.id,
      inFlight: Boolean(inFlightIds?.has(item.id)),
      justSpawned: false,
      num: item.number,
      originRoomLabel: originRoomLabel(item),
      placeholder: Boolean(inFlightIds?.has(item.id)),
      progress,
      reviewerId,
      reviewing,
      shippedAt: formatClockHHMM(item.updated_at),
      statusText,
      statusTone,
      tagLabel: tag.label,
      tagTone: tag.tone,
      title: item.title,
      waitingForApproval,
      workItem: item,
    };
    buckets[col].push(card);
    cardsById.set(card.id, card);
  }

  const crew: FactoryCrewSlotState[] = [...crewPersonaById.values()].map(
    (persona) => {
      const bound = activeCardByAgent.get(persona.id);
      if (bound) {
        return {
          cardId: bound.cardId,
          persona,
          progress: bound.progress,
          status: bound.status,
          ticketNum: bound.ticketNum,
        };
      }
      const studio = studioByActorId.get(persona.id);
      if (
        studio &&
        studio.work_item_id &&
        (studio.state === "working" ||
          studio.state === "look_around" ||
          studio.state === "needs_you")
      ) {
        const boundCard = cardsById.get(studio.work_item_id);
        if (boundCard) {
          return {
            cardId: boundCard.id,
            persona,
            progress: studio.state === "needs_you" ? 0.85 : 0.52,
            status: studio.state === "needs_you" ? "reviewing" : "working",
            ticketNum: boundCard.num,
          };
        }
      }
      return {
        cardId: null,
        persona,
        progress: 0,
        status: "idle",
        ticketNum: null,
      };
    },
  );

  const approvableReadyCount = buckets.ready.filter(
    (card) => card.approvable,
  ).length;

  return {
    approvableReadyCount,
    cardsById,
    columns: buckets,
    crew,
    currentHour: now.getHours(),
    hourly: computeHourlyMovedBuckets(items, now),
    lead,
    readyCount: buckets.ready.length,
    shippedTotal: buckets.shipped.length,
    workingCount: buckets.working.length,
  };
}
