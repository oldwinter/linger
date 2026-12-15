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

export interface CrewScenarioFlowSegment {
  readonly kind: "entry" | "chain" | "standalone";
  readonly nodes: readonly CrewScenarioFlowNode[];
  readonly standaloneGate?: CrewHandoffMode;
}

export interface CrewScenarioFlowPreview {
  readonly nodes: readonly CrewScenarioFlowNode[];
  readonly scenarioKey: string;
  readonly segments: readonly CrewScenarioFlowSegment[];
}

export type CrewDiffSection =
  | {
      readonly flow: CrewScenarioFlowPreview | null;
      readonly id: string;
      readonly items: readonly EffectiveCrewOperationView[];
      readonly kind: "scenario";
      readonly scenarioKey: string;
      readonly scenarioName: string | undefined;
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

  // Strictly build the flow from existing scenario state plus currently
  // checked operations — never draw unchecked proposed changes.
  const checkedItems = sectionItems.filter((item) => item.checked);

  for (const item of checkedItems) {
    const op = item.operation;
    if (op.kind === "upsert_scenario") {
      const candidate =
        item.effectiveScenarioEntryHelper?.actorId ??
        item.entryHelper?.actorId ??
        op.payload.entry_agent_actor_id;
      if (candidate) entryActorId = candidate;
    }
  }

  for (const item of checkedItems) {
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

  const orderedRoles = [...roles.values()].sort((a, b) => a.order - b.order);
  const incomingCount = new Map<string, number>();
  for (const role of orderedRoles) {
    if (role.handoffToActorId && role.handoffToActorId !== role.actorId) {
      incomingCount.set(
        role.handoffToActorId,
        (incomingCount.get(role.handoffToActorId) ?? 0) + 1,
      );
    }
  }

  const makeNode = (
    actorId: string,
    incomingGate?: CrewHandoffMode,
  ): CrewScenarioFlowNode => ({
    actorId,
    helper: resolveHelperDisplay(actorId, plan.roster),
    incomingGate,
    isEntry: Boolean(entryActorId && actorId === entryActorId),
  });

  const emittedEdges = new Set<string>();
  const usedInChain = new Set<string>();
  const chainSegments: CrewScenarioFlowSegment[] = [];

  const followDirectedChain = (startActorId: string) => {
    const firstRole = roles.get(startActorId);
    if (
      !firstRole?.handoffToActorId ||
      firstRole.handoffToActorId === startActorId
    ) {
      return;
    }
    const firstEdgeKey = `${startActorId}->${firstRole.handoffToActorId}`;
    if (emittedEdges.has(firstEdgeKey)) {
      return;
    }

    const segmentNodes: CrewScenarioFlowNode[] = [
      makeNode(startActorId, undefined),
    ];
    const seenInSegment = new Set<string>([startActorId]);
    let cursorId = startActorId;

    while (true) {
      const cursorRole = roles.get(cursorId);
      const nextId = cursorRole?.handoffToActorId;
      if (!cursorRole || !nextId || nextId === cursorId) {
        break;
      }
      const edgeKey = `${cursorId}->${nextId}`;
      if (emittedEdges.has(edgeKey)) {
        break;
      }
      emittedEdges.add(edgeKey);
      usedInChain.add(cursorId);
      usedInChain.add(nextId);

      // Always keep the directed target node and its gate label — including
      // edges pointing to already-visited recipients (e.g. B reporting directly
      // back to Entry A) and role-less handoff recipients (e.g. Entry A -> C).
      segmentNodes.push(makeNode(nextId, cursorRole.handoffMode));

      if (seenInSegment.has(nextId)) {
        break;
      }
      const nextRole = roles.get(nextId);
      if (!nextRole?.handoffToActorId || nextRole.handoffToActorId === nextId) {
        break;
      }
      seenInSegment.add(nextId);
      cursorId = nextId;
    }

    if (segmentNodes.length > 1) {
      chainSegments.push({ kind: "chain", nodes: segmentNodes });
    }
  };

  // 1. Follow outgoing handoff from Entry first (even when the target has no role row).
  if (entryActorId) {
    followDirectedChain(entryActorId);
  }

  // 2. Follow remaining directed chain heads (zero incoming role edges) in proposal order.
  for (const role of orderedRoles) {
    if (
      role.handoffToActorId &&
      role.handoffToActorId !== role.actorId &&
      (incomingCount.get(role.actorId) ?? 0) === 0
    ) {
      followDirectedChain(role.actorId);
    }
  }

  // 3. Follow any remaining un-emitted directed edges (e.g. mutual cycles).
  for (const role of orderedRoles) {
    if (role.handoffToActorId && role.handoffToActorId !== role.actorId) {
      followDirectedChain(role.actorId);
    }
  }

  const segments: CrewScenarioFlowSegment[] = [];

  // Show standalone Entry badge first when Entry is not already displayed inside a chain.
  if (entryActorId && !usedInChain.has(entryActorId)) {
    segments.push({
      kind: "entry",
      nodes: [makeNode(entryActorId, undefined)],
    });
  }

  segments.push(...chainSegments);

  // Show independent roles with no direct handoff edges as separate standalone items.
  for (const role of orderedRoles) {
    if (role.actorId === entryActorId && !usedInChain.has(role.actorId)) {
      continue;
    }
    if (!usedInChain.has(role.actorId)) {
      segments.push({
        kind: "standalone",
        nodes: [makeNode(role.actorId, undefined)],
        standaloneGate:
          role.handoffMode === "on_demand" ? "on_demand" : undefined,
      });
    }
  }

  if (segments.length === 0) return null;
  const nodes = segments.flatMap((segment) => segment.nodes);
  return { nodes, scenarioKey, segments };
}

function resolveBucketScenarioName(
  items: readonly EffectiveCrewOperationView[],
  existingScenario: CrewScenario | undefined,
): string | undefined {
  // 1. Checked parent upsert_scenario name takes top priority.
  for (const item of items) {
    if (item.operation.kind === "upsert_scenario" && item.checked) {
      const name =
        item.effectiveScenarioName?.trim() ||
        item.operation.payload.scenario_name?.trim();
      if (name) return name;
    }
  }
  // 2. Any parent upsert_scenario name (even if unchecked) prevents leaking role IDs.
  for (const item of items) {
    if (item.operation.kind === "upsert_scenario") {
      const name =
        item.operation.payload.scenario_name?.trim() ||
        item.effectiveScenarioName?.trim();
      if (name) return name;
    }
  }
  // 3. Existing persisted scenario name.
  if (existingScenario?.name?.trim()) {
    return existingScenario.name.trim();
  }
  // 4. Explicit human-readable scenario_name carried on any role item.
  for (const item of items) {
    const name =
      item.effectiveScenarioName?.trim() ||
      item.operation.payload.scenario_name?.trim();
    if (name) return name;
  }
  // Never fall back to raw target_label / actor-* internal identifiers.
  return undefined;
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

  const scenarioBuckets = new Map<string, EffectiveCrewOperationView[]>();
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
      let bucket = scenarioBuckets.get(scenarioKey);
      if (!bucket) {
        bucket = [];
        scenarioBuckets.set(scenarioKey, bucket);
        sectionOrder.push({ key: scenarioKey, kind: "scenario" });
      }
      bucket.push(item);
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
      const items = scenarioBuckets.get(entry.key)!;
      const existingSc = existingScenarioByKey.get(entry.key);
      sections.push({
        flow: buildScenarioFlow(entry.key, items, plan, existingSc),
        id: `section-scenario-${entry.key}`,
        items,
        kind: "scenario",
        scenarioKey: entry.key,
        scenarioName: resolveBucketScenarioName(items, existingSc),
      });
    }
  }
  return sections;
}
