import {
  resolveHelperDisplay,
  type EffectiveCrewOperationView,
  type EffectiveCrewPlan,
  type ResolvedHelperDisplay,
} from "./crew-effective-plan";
import type { CrewHandoffMode, CrewScenario } from "./crew-model";

export interface CrewScenarioFlowEdge {
  readonly fromActorId: string;
  readonly handoffMode: CrewHandoffMode;
  readonly toActorId?: string;
}

export interface CrewScenarioFlowNode {
  readonly actorId: string;
  readonly helper: ResolvedHelperDisplay | undefined;
  readonly incomingGate?: CrewHandoffMode;
  readonly isEntry: boolean;
}

export interface CrewScenarioFlowPreview {
  readonly nodes: readonly CrewScenarioFlowNode[];
  readonly scenarioKey: string;
}

export type CrewDiffSection =
  | {
      readonly flow: CrewScenarioFlowPreview | null;
      readonly id: string;
      readonly items: readonly EffectiveCrewOperationView[];
      readonly kind: "scenario";
      readonly scenarioKey: string;
      readonly scenarioName: string;
    }
  | {
      readonly id: string;
      readonly items: readonly EffectiveCrewOperationView[];
      readonly kind: "group";
    };

interface EffectiveRoleNode {
  actorId: string;
  handoffMode: CrewHandoffMode;
  handoffToActorId?: string;
  order: number;
}

function buildScenarioFlow(
  scenarioKey: string,
  sectionItems: readonly EffectiveCrewOperationView[],
  plan: EffectiveCrewPlan,
  existingScenario: CrewScenario | undefined,
): CrewScenarioFlowPreview | null {
  let entryActorId = existingScenario?.entry_agent_actor_id || undefined;
  const roles = new Map<string, EffectiveRoleNode>();
  let nextOrder = 0;

  if (existingScenario) {
    for (const role of existingScenario.roles) {
      if (!role.actor_id) continue;
      roles.set(role.actor_id, {
        actorId: role.actor_id,
        handoffMode: role.handoff_mode,
        handoffToActorId: role.handoff_to_actor_id,
        order: nextOrder++,
      });
    }
  }

  // Apply checked operations (or all items as preview if nothing is checked yet
  // so the flow stays informative while toggling).
  const activeItems = sectionItems.some((item) => item.checked)
    ? sectionItems.filter((item) => item.checked)
    : sectionItems;

  for (const item of activeItems) {
    const op = item.operation;
    if (op.kind === "upsert_scenario") {
      const candidate =
        item.entryHelper?.actorId ??
        item.effectiveScenarioEntryHelper?.actorId ??
        op.payload.entry_agent_actor_id;
      if (candidate) entryActorId = candidate;
    }
  }

  for (const item of activeItems) {
    const op = item.operation;
    if (op.kind === "set_scenario_role") {
      if (item.entryHelper?.actorId) {
        entryActorId = item.entryHelper.actorId;
      }
      if (item.actorId) {
        const existing = roles.get(item.actorId);
        roles.set(item.actorId, {
          actorId: item.actorId,
          handoffMode: item.effectiveHandoffMode ?? "ask_user_first",
          handoffToActorId: item.effectiveHandoffToActorId,
          order: existing?.order ?? nextOrder++,
        });
      }
    } else if (op.kind === "remove_scenario_role" && item.actorId) {
      roles.delete(item.actorId);
    }
  }

  const nodes: CrewScenarioFlowNode[] = [];
  const visited = new Set<string>();

  if (entryActorId) {
    visited.add(entryActorId);
    nodes.push({
      actorId: entryActorId,
      helper: resolveHelperDisplay(entryActorId, plan.roster),
      isEntry: true,
    });
  }

  // Sort roles so entry's outgoing target or chain heads appear first, then
  // follow handoff_to_actor_id edges cleanly without cycling.
  const orderedRoles = [...roles.values()].sort((a, b) => a.order - b.order);
  const incomingCount = new Map<string, number>();
  for (const r of orderedRoles) {
    if (
      r.handoffToActorId &&
      roles.has(r.handoffToActorId) &&
      r.handoffToActorId !== r.actorId
    ) {
      incomingCount.set(
        r.handoffToActorId,
        (incomingCount.get(r.handoffToActorId) ?? 0) + 1,
      );
    }
  }

  const appendChainFrom = (
    start: EffectiveRoleNode,
    incomingGate?: CrewHandoffMode,
  ) => {
    let cursor: EffectiveRoleNode | undefined = start;
    let gate = incomingGate;
    while (cursor && !visited.has(cursor.actorId)) {
      visited.add(cursor.actorId);
      nodes.push({
        actorId: cursor.actorId,
        helper: resolveHelperDisplay(cursor.actorId, plan.roster),
        incomingGate: gate,
        isEntry: false,
      });
      const nextId = cursor.handoffToActorId;
      const nextGate = cursor.handoffMode;
      if (nextId && nextId !== cursor.actorId) {
        const nextRole = roles.get(nextId);
        if (nextRole && !visited.has(nextRole.actorId)) {
          cursor = nextRole;
          gate = nextGate;
          continue;
        }
        if (!nextRole && !visited.has(nextId)) {
          visited.add(nextId);
          nodes.push({
            actorId: nextId,
            helper: resolveHelperDisplay(nextId, plan.roster),
            incomingGate: nextGate,
            isEntry: false,
          });
        }
      }
      break;
    }
  };

  // If entry itself holds a role with a handoff target, follow it first.
  const entryRole = entryActorId ? roles.get(entryActorId) : undefined;
  if (entryRole?.handoffToActorId) {
    const firstTarget = roles.get(entryRole.handoffToActorId);
    if (firstTarget) {
      appendChainFrom(firstTarget, entryRole.handoffMode);
    }
  }

  // Visit chain heads (zero incoming role edges) first, then any remaining roles.
  for (const role of orderedRoles) {
    if (
      !visited.has(role.actorId) &&
      (incomingCount.get(role.actorId) ?? 0) === 0
    ) {
      appendChainFrom(
        role,
        role.handoffMode === "on_demand" ? "on_demand" : undefined,
      );
    }
  }
  for (const role of orderedRoles) {
    if (!visited.has(role.actorId)) {
      appendChainFrom(
        role,
        role.handoffMode === "on_demand" ? "on_demand" : undefined,
      );
    }
  }

  if (nodes.length === 0) return null;
  return { nodes, scenarioKey };
}

/**
 * Visually organizes effective crew operations into Scenario workflow sections
 * (each with a live visual handoff strip) and a Helper grouping section while
 * strictly preserving independent selection and canonical apply ordering.
 */
export function buildCrewDiffSections(
  plan: EffectiveCrewPlan,
  existingScenarios: readonly CrewScenario[],
): readonly CrewDiffSection[] {
  const existingScenarioByKey = new Map(
    existingScenarios.map((sc) => [sc.scenario_key, sc]),
  );

  const scenarioBuckets = new Map<
    string,
    {
      items: EffectiveCrewOperationView[];
      scenarioName: string;
    }
  >();
  const groupItems: EffectiveCrewOperationView[] = [];
  const sectionOrder: (
    | { kind: "scenario"; key: string }
    | { kind: "group" }
  )[] = [];
  let hasGroupSection = false;

  for (const item of plan.items) {
    const op = item.operation;
    if (
      op.kind === "upsert_scenario" ||
      op.kind === "set_scenario_role" ||
      op.kind === "remove_scenario_role"
    ) {
      const scenarioKey = op.payload.scenario_key?.trim() || op.operation_id;
      const existingSc = existingScenarioByKey.get(scenarioKey);
      const resolvedName =
        item.effectiveScenarioName ||
        op.payload.scenario_name?.trim() ||
        existingSc?.name ||
        op.target_label;
      let bucket = scenarioBuckets.get(scenarioKey);
      if (!bucket) {
        bucket = { items: [], scenarioName: resolvedName };
        scenarioBuckets.set(scenarioKey, bucket);
        sectionOrder.push({ key: scenarioKey, kind: "scenario" });
      } else if (!bucket.scenarioName && resolvedName) {
        bucket.scenarioName = resolvedName;
      }
      bucket.items.push(item);
    } else {
      if (!hasGroupSection) {
        hasGroupSection = true;
        sectionOrder.push({ kind: "group" });
      }
      groupItems.push(item);
    }
  }

  const sections: CrewDiffSection[] = [];
  for (const entry of sectionOrder) {
    if (entry.kind === "group") {
      sections.push({
        id: "section-groups",
        items: groupItems,
        kind: "group",
      });
    } else {
      const bucket = scenarioBuckets.get(entry.key)!;
      const existingSc = existingScenarioByKey.get(entry.key);
      sections.push({
        flow: buildScenarioFlow(entry.key, bucket.items, plan, existingSc),
        id: `section-scenario-${entry.key}`,
        items: bucket.items,
        kind: "scenario",
        scenarioKey: entry.key,
        scenarioName: bucket.scenarioName,
      });
    }
  }
  return sections;
}
