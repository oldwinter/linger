import { useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import {
  readFigureOverrides,
  setFigureOverride,
  subscribeFigureOverrides,
  type FigureOverrides,
} from "@/features/agent-tower-lingerx/preferences";
import type { Player } from "@/features/agent-tower-lingerx/pocket/album/seating";
import { useLiveStudioSnapshot } from "@/features/live-studio/queries";
import {
  buildStudioUrl,
  buildTowerHash,
  type StudioHistoryState,
  type StudioSelectionHandoff,
  type StudioSelectionStore,
} from "@/features/live-studio/studio-hash";
import { tenantAgentsQueryOptions } from "@/features/rooms/bootstrap-queries";
import {
  agentAvatarAppearance,
  figureKey,
  resolveAgentAvatarKey,
} from "@/features/rooms/members/agent-avatar";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import type {
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectedNode,
  OpsCanvasStageSize,
  OpsCanvasViewport,
} from "./ops-canvas-types";
import {
  computeFlightViewport,
  computeVisibleWorldBounds,
  geometryIntersectsWorldRect,
} from "./ops-canvas-viewport";

export type CanvasFigureFamily = "band" | "beat" | "note";

export interface CanvasAgentFigureInfo {
  readonly actorId: string;
  readonly figure: Player;
  readonly color: string;
  readonly family: CanvasFigureFamily;
  readonly index: number;
  readonly number: string;
  readonly hasOverride: boolean;
}

const ORDERED_FAMILIES: readonly CanvasFigureFamily[] = [
  "band",
  "beat",
  "note",
];
const FIGURE_ID_RE = /^(band|beat|note)_(0[1-9]|1[0-9]|2[0-7])$/;

export function isCanonicalPlayerId(value: string): value is Player {
  return FIGURE_ID_RE.test(value);
}

export function figureNumberForId(figure: string): {
  readonly family: CanvasFigureFamily;
  readonly index: number;
  readonly number: string;
} {
  const match = FIGURE_ID_RE.exec(figure);
  if (!match) {
    return { family: "band", index: 1, number: "01" };
  }
  const family = match[1] as CanvasFigureFamily;
  const offset = Number(match[2]);
  const famIndex = ORDERED_FAMILIES.indexOf(family);
  const index = famIndex * 27 + offset;
  return {
    family,
    index,
    number: String(index).padStart(2, "0"),
  };
}

export function resolveCanvasNodeActorId(node: OpsCanvasNode): string {
  if (node.agentId?.trim()) return node.agentId.trim();
  if (node.id.startsWith("agent:")) return node.id.slice("agent:".length);
  return node.id;
}

export function resolveCanvasAgentFigure(input: {
  readonly actorId: string;
  readonly name: string;
  readonly avatarKey?: string;
  readonly storedKey?: string;
  readonly overrides: FigureOverrides;
}): CanvasAgentFigureInfo | undefined {
  const overrideRaw = Object.hasOwn(input.overrides, input.actorId)
    ? input.overrides[input.actorId]
    : undefined;
  const overrideFigure =
    overrideRaw && isCanonicalPlayerId(overrideRaw) ? overrideRaw : undefined;

  const resolvedAvatarKey = overrideFigure
    ? figureKey(overrideFigure)
    : resolveAgentAvatarKey({
        actorId: input.actorId,
        avatarKey: input.avatarKey,
        name: input.name,
        storedKey: input.storedKey,
      });
  const appearance = agentAvatarAppearance(
    resolvedAvatarKey,
    input.actorId || input.name,
  );
  const figure =
    overrideFigure ??
    (appearance.kind === "figure" && isCanonicalPlayerId(appearance.figure)
      ? appearance.figure
      : undefined);
  if (!figure) return undefined;
  const meta = figureNumberForId(figure);

  return {
    actorId: input.actorId,
    color: appearance.color,
    family: meta.family,
    figure,
    hasOverride: Boolean(overrideFigure),
    index: meta.index,
    number: meta.number,
  };
}

export function findNodeIdForStudioSelection(
  nodes: readonly OpsCanvasNode[],
  selection: StudioSelectionHandoff | null | undefined,
): string | null {
  if (!selection) return null;
  const actorId = selection.actorId?.trim() || null;
  const roomId = selection.roomId?.trim() || null;
  if (actorId) {
    const exactRoomAgent = roomId
      ? nodes.find(
          (node) =>
            node.kind === "agent" &&
            resolveCanvasNodeActorId(node) === actorId &&
            node.roomId === roomId,
        )
      : undefined;
    if (exactRoomAgent) return exactRoomAgent.id;

    const anyAgent = nodes.find(
      (node) =>
        node.kind === "agent" && resolveCanvasNodeActorId(node) === actorId,
    );
    if (anyAgent) return anyAgent.id;
  }
  if (roomId) {
    const exactRoom = nodes.find(
      (node) =>
        (node.kind === "room" || node.kind === "side_chat") &&
        (node.roomId === roomId || node.id === `room:${roomId}`),
    );
    if (exactRoom) return exactRoom.id;
  }
  return null;
}

export function selectionHandoffForCanvasNode(
  node: OpsCanvasNode | null | undefined,
): StudioSelectionHandoff {
  if (!node) return { actorId: null, roomId: null };
  if (node.kind === "agent") {
    return {
      actorId: resolveCanvasNodeActorId(node),
      roomId: node.roomId ?? null,
    };
  }
  if (node.kind === "room" || node.kind === "side_chat") {
    return {
      actorId: null,
      roomId: node.roomId ?? null,
    };
  }
  if (node.agentId) {
    return {
      actorId: node.agentId,
      roomId: node.roomId ?? null,
    };
  }
  return {
    actorId: null,
    roomId: node.roomId ?? null,
  };
}

export function useCanvasAgentFigures(
  client: TeamHubClient,
  tenantId: string,
  nodes: readonly OpsCanvasNode[],
  visible = true,
) {
  const [overrides, setOverrides] = useState<FigureOverrides>(() =>
    tenantId ? readFigureOverrides(tenantId) : {},
  );

  useEffect(() => {
    setOverrides(tenantId ? readFigureOverrides(tenantId) : {});
    if (!tenantId) return undefined;
    return subscribeFigureOverrides(() => {
      setOverrides(readFigureOverrides(tenantId));
    });
  }, [tenantId]);

  const hasAgentNodes = useMemo(
    () => nodes.some((node) => node.kind === "agent"),
    [nodes],
  );

  const agentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: Boolean(tenantId && hasAgentNodes),
  });

  const snapshotQuery = useLiveStudioSnapshot(tenantId, visible, hasAgentNodes);

  const rosterKeys = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agentsQuery.data?.items ?? []) {
      if (agent?.actor?.id && agent.avatar_key) {
        map.set(agent.actor.id, agent.avatar_key);
      }
    }
    return map;
  }, [agentsQuery.data?.items]);

  const snapshotKeys = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of snapshotQuery.data?.agents ?? []) {
      if (agent?.actor_id && agent.avatar_key) {
        map.set(agent.actor_id, agent.avatar_key);
      }
    }
    return map;
  }, [snapshotQuery.data]);

  const figureByNodeId = useMemo(() => {
    const map = new Map<string, CanvasAgentFigureInfo>();
    for (const node of nodes) {
      if (node.kind !== "agent") continue;
      const actorId = resolveCanvasNodeActorId(node);
      const info = resolveCanvasAgentFigure({
        actorId,
        avatarKey: rosterKeys.get(actorId),
        name: node.title || actorId,
        overrides,
        storedKey: snapshotKeys.get(actorId),
      });
      if (info) {
        map.set(node.id, info);
      }
    }
    return map;
  }, [nodes, overrides, rosterKeys, snapshotKeys]);

  const updateAgentFigure = useCallback(
    (actorId: string, figureId?: Player) => {
      if (!tenantId) return;
      const next = setFigureOverride(tenantId, actorId, figureId);
      setOverrides(next);
    },
    [tenantId],
  );

  return {
    figureByNodeId,
    overrides,
    updateAgentFigure,
  };
}

export function useCanvasFigureController(params: {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly visible: boolean;
  readonly location: { readonly pathname: string; readonly search: string };
  readonly nodes: readonly OpsCanvasNode[];
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly selectedNodeId: string | null;
  readonly inspectingNodeId: string | null;
  readonly initialSelection?: StudioSelectionHandoff;
  readonly selectionStore?: StudioSelectionStore;
  readonly viewportRef: RefObject<OpsCanvasViewport>;
  readonly stageSizeRef: RefObject<OpsCanvasStageSize>;
  readonly flyViewportTo: (viewport: OpsCanvasViewport) => void;
  readonly setSelectedNodeId: (nodeId: string | null) => void;
  readonly onSelectionChange?: (selection: StudioSelectionHandoff) => void;
  readonly onCloseFigureInspector: () => void;
}) {
  const {
    client,
    flyViewportTo,
    geometries,
    initialSelection,
    inspectingNodeId,
    location,
    nodes,
    onCloseFigureInspector,
    onSelectionChange,
    projectedById,
    selectedNodeId,
    selectionStore,
    setSelectedNodeId,
    stageSizeRef,
    tenantId,
    viewportRef,
    visible,
  } = params;

  const { figureByNodeId, overrides, updateAgentFigure } =
    useCanvasAgentFigures(client, tenantId, nodes, visible);

  useCanvasSelectionHandoff({
    flyViewportTo,
    geometries,
    initialSelection,
    nodes,
    onSelectionChange,
    projectedById,
    setSelectedNodeId,
    stageSizeRef,
    viewportRef,
  });

  const selectedStudioHandoff = useMemo(
    () =>
      selectionHandoffForCanvasNode(
        selectedNodeId ? projectedById.get(selectedNodeId)?.node : null,
      ),
    [projectedById, selectedNodeId],
  );
  const hudTowerHref = useMemo(
    () => buildStudioUrl(location, buildTowerHash(selectedStudioHandoff)),
    [location, selectedStudioHandoff],
  );
  const hudTowerState = useMemo<StudioHistoryState>(
    () => ({
      studioFlyIn: Boolean(
        selectedStudioHandoff.actorId || selectedStudioHandoff.roomId,
      ),
      studioGen: selectionStore?.currentGen() ?? 0,
    }),
    [
      selectedStudioHandoff.actorId,
      selectedStudioHandoff.roomId,
      selectionStore,
    ],
  );
  const handleBeforeNavigateStudio = useCallback(() => {
    onCloseFigureInspector();
    onSelectionChange?.(selectedStudioHandoff);
  }, [onCloseFigureInspector, onSelectionChange, selectedStudioHandoff]);

  const inspectingProjected = inspectingNodeId
    ? (projectedById.get(inspectingNodeId) ?? null)
    : null;
  const inspectingInfo = inspectingProjected
    ? figureByNodeId.get(inspectingProjected.node.id)
    : undefined;
  const inspectingTarget =
    inspectingProjected && inspectingProjected.node.kind === "agent"
      ? {
          actorId: resolveCanvasNodeActorId(inspectingProjected.node),
          agentTitle: inspectingProjected.title,
          figureInfo: inspectingInfo,
          handoff: selectionHandoffForCanvasNode(inspectingProjected.node),
          nodeId: inspectingProjected.node.id,
          roomHref: inspectingProjected.node.roomId
            ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(inspectingProjected.node.roomId)}/chat`
            : null,
          towerHref: buildStudioUrl(
            location,
            buildTowerHash(
              selectionHandoffForCanvasNode(inspectingProjected.node),
            ),
          ),
          towerState: {
            studioFlyIn: true,
            studioGen: selectionStore?.currentGen() ?? 0,
          } satisfies StudioHistoryState,
        }
      : null;

  return {
    figureByNodeId,
    handleBeforeNavigateStudio,
    hudListHref: buildStudioUrl(location, ""),
    hudTowerHref,
    hudTowerState,
    inspectingTarget,
    overrides,
    updateAgentFigure,
  };
}

export function useCanvasSelectionHandoff(params: {
  readonly initialSelection?: StudioSelectionHandoff;
  readonly nodes: readonly OpsCanvasNode[];
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly viewportRef: RefObject<OpsCanvasViewport>;
  readonly stageSizeRef: RefObject<OpsCanvasStageSize>;
  readonly flyViewportTo: (viewport: OpsCanvasViewport) => void;
  readonly setSelectedNodeId: (nodeId: string | null) => void;
  readonly onSelectionChange?: (selection: StudioSelectionHandoff) => void;
}) {
  const {
    flyViewportTo,
    geometries,
    initialSelection,
    nodes,
    onSelectionChange,
    projectedById,
    setSelectedNodeId,
    stageSizeRef,
    viewportRef,
  } = params;
  const appliedRef = useRef<string | null>(null);
  const incomingKey =
    initialSelection && (initialSelection.actorId || initialSelection.roomId)
      ? `${initialSelection.actorId ?? ""}\0${initialSelection.roomId ?? ""}`
      : null;

  useEffect(() => {
    if (!incomingKey || nodes.length === 0 || geometries.size === 0) return;
    if (appliedRef.current === incomingKey) return;
    appliedRef.current = incomingKey;
    const matchedNodeId = findNodeIdForStudioSelection(nodes, initialSelection);
    if (!matchedNodeId) return;
    setSelectedNodeId(matchedNodeId);
    const geom = geometries.get(matchedNodeId);
    if (geom) {
      const visibleRect = computeVisibleWorldBounds(
        viewportRef.current,
        stageSizeRef.current,
        -40,
      );
      if (!geometryIntersectsWorldRect(geom, visibleRect)) {
        flyViewportTo(
          computeFlightViewport(
            geom,
            stageSizeRef.current,
            Math.max(viewportRef.current.zoom, 0.9),
          ),
        );
      }
    }
    const matchedNode = projectedById.get(matchedNodeId)?.node;
    if (matchedNode) {
      onSelectionChange?.(selectionHandoffForCanvasNode(matchedNode));
    }
  }, [
    flyViewportTo,
    geometries,
    incomingKey,
    initialSelection,
    nodes,
    onSelectionChange,
    projectedById,
    setSelectedNodeId,
    stageSizeRef,
    viewportRef,
  ]);
}
