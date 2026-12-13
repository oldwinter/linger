import { BeakerIcon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { m as motionElem, useReducedMotion } from "motion/react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { NodeAwakeningStatus } from "./evolution-atlas-actions";
import {
  epochSubtitleMessage,
  epochTitleMessage,
  evolutionAtlasMessages as m,
  getNodeMessages,
  lineageTitleMessage,
} from "./evolution-atlas.messages";
import {
  EVOLUTION_EPOCHS,
  EVOLUTION_LINEAGES,
  LINEAGE_BY_ID,
  edgeKey,
  type CausalClosure,
  type EvolutionEpochId,
  type EvolutionLineageId,
  type EvolutionNodeDefinition,
} from "./evolution-manifest";

interface MeasuredEdge {
  readonly key: string;
  readonly path: string;
  readonly endX: number;
  readonly endY: number;
  readonly strokeVar: string;
  readonly isHorizon: boolean;
  readonly inCausalChain: boolean;
}

export interface EvolutionStrataCanvasProps {
  readonly visibleNodes: readonly EvolutionNodeDefinition[];
  readonly selectedNodeId: string | null;
  readonly causalClosure: CausalClosure | null;
  readonly activeLineage: EvolutionLineageId | null;
  readonly showHorizon: boolean;
  readonly awakeningById: Readonly<Record<string, NodeAwakeningStatus>>;
  readonly onSelectNode: (nodeId: string, openMobileSheet?: boolean) => void;
  readonly onToggleLineage: (lineageId: EvolutionLineageId) => void;
  readonly registerEpochRef: (
    epochId: EvolutionEpochId,
    el: HTMLElement | null,
  ) => void;
}

/**
 * Orbital Strata Atlas:
 * - Desktop (`lg+`): 5 Epoch strata rows × 6 Lineage coordinate columns overlaid
 *   with ResizeObserver-measured cubic Bezier causal curves. Selecting any node
 *   illuminates its full ancestor-to-descendant evolutionary trajectory.
 * - Narrow viewports (`< lg`): automatically collapses into a zero-overflow
 *   vertical Chronolith epoch stream with tap-to-inspect specimen rows.
 */
const DESKTOP_MATRIX_COLUMNS = {
  gridTemplateColumns: "128px repeat(6, minmax(150px, 1fr))",
} as const;

const DESKTOP_MATRIX_MIN_WIDTH = {
  minWidth: "1088px",
} as const;

export function EvolutionStrataCanvas({
  visibleNodes,
  selectedNodeId,
  causalClosure,
  activeLineage,
  showHorizon,
  awakeningById,
  onSelectNode,
  onToggleLineage,
  registerEpochRef,
}: EvolutionStrataCanvasProps) {
  const t = useT();
  const reduceMotion = useReducedMotion();
  const matrixRef = useRef<HTMLDivElement>(null);
  const columnHeaderRefs = useRef<Map<EvolutionLineageId, HTMLButtonElement>>(
    new Map(),
  );
  const nodeElementsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [edges, setEdges] = useState<readonly MeasuredEdge[]>([]);
  const [svgSize, setSvgSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const visibleEpochs = useMemo(
    () =>
      EVOLUTION_EPOCHS.filter(
        (epoch) => showHorizon || !epoch.isHorizon,
      ).filter(
        (epoch) =>
          visibleNodes.some((node) => node.epochId === epoch.id) ||
          epoch.isHorizon,
      ),
    [showHorizon, visibleNodes],
  );

  const visibleIdSet = useMemo(
    () => new Set(visibleNodes.map((node) => node.id)),
    [visibleNodes],
  );

  const nodesByCell = useMemo(() => {
    const map = new Map<string, EvolutionNodeDefinition[]>();
    for (const node of visibleNodes) {
      const key = `${node.epochId}:${node.lineageId}`;
      const existing = map.get(key);
      if (existing) existing.push(node);
      else map.set(key, [node]);
    }
    return map;
  }, [visibleNodes]);

  const nodesByEpoch = useMemo(() => {
    const map = new Map<EvolutionEpochId, EvolutionNodeDefinition[]>();
    for (const node of visibleNodes) {
      const existing = map.get(node.epochId);
      if (existing) existing.push(node);
      else map.set(node.epochId, [node]);
    }
    return map;
  }, [visibleNodes]);

  const registerNodeRef = useCallback(
    (nodeId: string, element: HTMLButtonElement | null) => {
      if (element) {
        nodeElementsRef.current.set(nodeId, element);
      } else {
        nodeElementsRef.current.delete(nodeId);
      }
    },
    [],
  );

  const measureEdges = useCallback(() => {
    const container = matrixRef.current;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();
    if (containerRect.width <= 0 || containerRect.height <= 0) return;

    const nextEdges: MeasuredEdge[] = [];
    for (const child of visibleNodes) {
      const childEl = nodeElementsRef.current.get(child.id);
      if (!childEl) continue;
      const childRect = childEl.getBoundingClientRect();
      if (childRect.width <= 0 || childRect.height <= 0) continue;

      const endX = childRect.left - containerRect.left + childRect.width / 2;
      const endY = childRect.top - containerRect.top;

      for (const parentId of child.parentIds ?? []) {
        if (!visibleIdSet.has(parentId)) continue;
        const parentEl = nodeElementsRef.current.get(parentId);
        if (!parentEl) continue;
        const parentRect = parentEl.getBoundingClientRect();
        if (parentRect.width <= 0 || parentRect.height <= 0) continue;

        const startX =
          parentRect.left - containerRect.left + parentRect.width / 2;
        const startY = parentRect.bottom - containerRect.top;

        const verticalSpan = Math.abs(endY - startY);
        const horizontalSpan = Math.abs(endX - startX);
        const curveTension = Math.max(
          26,
          Math.min(110, verticalSpan * 0.46 + horizontalSpan * 0.08),
        );

        const path =
          endY >= startY - 4
            ? `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${startX.toFixed(1)} ${(startY + curveTension).toFixed(1)}, ${endX.toFixed(1)} ${(endY - curveTension).toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`
            : `M ${startX.toFixed(1)} ${(parentRect.top - containerRect.top + parentRect.height / 2).toFixed(1)} C ${((startX + endX) / 2).toFixed(1)} ${(parentRect.top - containerRect.top).toFixed(1)}, ${((startX + endX) / 2).toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;

        const key = edgeKey(parentId, child.id);
        const lineage = LINEAGE_BY_ID[child.lineageId];
        nextEdges.push({
          key,
          path,
          endX,
          endY,
          strokeVar: lineage.svgStrokeVar,
          isHorizon: child.status === "horizon",
          inCausalChain: Boolean(causalClosure?.edgeKeys.has(key)),
        });
      }
    }

    setSvgSize({
      width: Math.ceil(containerRect.width),
      height: Math.ceil(containerRect.height),
    });
    setEdges(nextEdges);
  }, [causalClosure, visibleIdSet, visibleNodes]);

  useLayoutEffect(() => {
    measureEdges();
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(measureEdges);
    const container = matrixRef.current;
    let observer: ResizeObserver | undefined;
    if (container && typeof ResizeObserver === "function") {
      observer = new ResizeObserver(measureEdges);
      observer.observe(container);
    }
    window.addEventListener("resize", measureEdges);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", measureEdges);
    };
  }, [measureEdges]);

  useLayoutEffect(() => {
    if (!activeLineage) return;
    const header = columnHeaderRefs.current.get(activeLineage);
    if (header && typeof header.scrollIntoView === "function") {
      header.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
        inline: "nearest",
      });
    }
  }, [activeLineage]);

  return (
    <div className="min-w-0">
      {/* =================================================================== */}
      {/* DESKTOP 2D ORBITAL STRATA COORDINATE MATRIX (lg+)                   */}
      {/* =================================================================== */}
      <div
        className="workspace-scrollbar hidden overflow-x-auto pb-2 lg:block"
        data-testid="evolution-strata-desktop"
      >
        <div style={DESKTOP_MATRIX_MIN_WIDTH}>
          {/* 6-Lineage Coordinate Column Header */}
          <div
            className="z-30 grid gap-2.5 border-b border-border bg-background py-2.5"
            style={DESKTOP_MATRIX_COLUMNS}
          >
            <div className="flex flex-col justify-end px-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t(m.genesisOriginLabel)}
              </span>
            </div>
            {EVOLUTION_LINEAGES.map((lineage) => {
              const active = activeLineage === lineage.id;
              const dimmed = activeLineage !== null && !active;
              return (
                <button
                  aria-pressed={active}
                  className={cn(
                    "group relative flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-lg border px-2.5 py-1.5 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                    active
                      ? "border-app-border-strong bg-card shadow-xs"
                      : "border-transparent bg-muted/40 hover:border-border hover:bg-card",
                    dimmed && "opacity-50 hover:opacity-100",
                  )}
                  data-testid={`lineage-column-${lineage.id}`}
                  key={lineage.id}
                  onClick={() => onToggleLineage(lineage.id)}
                  ref={(el) => {
                    if (el) columnHeaderRefs.current.set(lineage.id, el);
                    else columnHeaderRefs.current.delete(lineage.id);
                  }}
                  title={t(lineageTitleMessage(lineage.id))}
                  type="button"
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: lineage.svgStrokeVar }}
                    />
                    <span className="whitespace-nowrap text-xs font-medium text-foreground">
                      {t(lineageTitleMessage(lineage.id))}
                    </span>
                  </div>
                  {active ? (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-2.5 bottom-0 h-0.5 rounded-full"
                      style={{ backgroundColor: lineage.svgStrokeVar }}
                    />
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* Strata Grid + SVG Causal Curve Overlay */}
          <div className="relative" ref={matrixRef}>
            {/* Measured SVG Bezier Causal Curves */}
            {svgSize.width > 0 && svgSize.height > 0 ? (
              <svg
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-10 overflow-visible"
                data-testid="evolution-causal-svg"
                height={svgSize.height}
                viewBox={`0 0 ${svgSize.width} ${svgSize.height}`}
                width={svgSize.width}
              >
                {/* Render non-highlighted edges underneath highlighted causal chain */}
                {edges
                  .filter((edge) => !edge.inCausalChain)
                  .map((edge) => (
                    <path
                      d={edge.path}
                      fill="none"
                      key={edge.key}
                      stroke={edge.strokeVar}
                      strokeDasharray={edge.isHorizon ? "4 4" : undefined}
                      strokeLinecap="round"
                      strokeOpacity={selectedNodeId ? 0.12 : 0.28}
                      strokeWidth="1.2"
                    />
                  ))}
                {edges
                  .filter((edge) => edge.inCausalChain)
                  .map((edge) => (
                    <g data-causal-edge="active" key={edge.key}>
                      <path
                        d={edge.path}
                        fill="none"
                        stroke={edge.strokeVar}
                        strokeDasharray={edge.isHorizon ? "5 4" : undefined}
                        strokeLinecap="round"
                        strokeOpacity="0.92"
                        strokeWidth="2.25"
                      />
                      <circle
                        cx={edge.endX}
                        cy={edge.endY}
                        fill={edge.strokeVar}
                        r="3"
                      />
                    </g>
                  ))}
              </svg>
            ) : null}

            {/* 5 Epoch Strata Rows */}
            {visibleEpochs.map((epoch) => {
              const epochNodes = nodesByEpoch.get(epoch.id) ?? [];
              return (
                <section
                  aria-label={t(epochTitleMessage(epoch.id))}
                  className={cn(
                    "relative grid gap-2.5 border-b py-5",
                    epoch.isHorizon
                      ? "mt-3 rounded-2xl border border-dashed border-app-border-strong bg-muted/40 px-2.5 py-5"
                      : "border-border",
                  )}
                  data-epoch-id={epoch.id}
                  data-horizon={epoch.isHorizon ? "true" : undefined}
                  key={epoch.id}
                  ref={(el) => registerEpochRef(epoch.id, el)}
                  style={DESKTOP_MATRIX_COLUMNS}
                >
                  {/* Left Geological Epoch Coordinate Axis */}
                  <div className="relative z-20 flex flex-col gap-1 pr-2">
                    <div className="flex items-baseline gap-2">
                      <span className="font-slab text-xl leading-none font-semibold text-foreground">
                        {epoch.numeral}
                      </span>
                      <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                        {epochNodes.length}
                      </span>
                    </div>
                    <h2 className="text-xs leading-snug font-semibold text-foreground">
                      {t(epochTitleMessage(epoch.id))}
                    </h2>
                    <span className="font-mono text-[11px] leading-tight text-muted-foreground tabular-nums">
                      {epoch.versionSpan}
                    </span>
                    <span className="text-[11px] leading-tight text-muted-foreground">
                      {epoch.dateSpan}
                    </span>
                    {epoch.isHorizon ? (
                      <span className="mt-1 inline-flex w-fit items-center rounded border border-dashed border-app-border-strong px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {t(m.statusHorizon)}
                      </span>
                    ) : null}
                  </div>

                  {/* 6 Lineage Track Columns */}
                  {EVOLUTION_LINEAGES.map((lineage) => {
                    const cellNodes =
                      nodesByCell.get(`${epoch.id}:${lineage.id}`) ?? [];
                    const columnDimmed =
                      activeLineage !== null && activeLineage !== lineage.id;
                    return (
                      <div
                        className={cn(
                          "relative flex flex-col justify-center gap-2.5",
                          columnDimmed && "opacity-30",
                        )}
                        key={lineage.id}
                        style={{ minHeight: "92px" }}
                      >
                        {/* Subtle coordinate track hairline */}
                        <span
                          aria-hidden="true"
                          className={cn(
                            "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2",
                            epoch.isHorizon
                              ? "border-l border-dashed border-border"
                              : "bg-border/60",
                          )}
                        />
                        {cellNodes.map((node) => {
                          const nodeMessages = getNodeMessages(node.id);
                          const selected = selectedNodeId === node.id;
                          const inCausal =
                            causalClosure === null ||
                            causalClosure.all.has(node.id);
                          const awakening = awakeningById[node.id] ?? {
                            awakened: false,
                            source: "none",
                          };
                          const isAnchor = node.prominence === "anchor";
                          const isHorizonNode = node.status === "horizon";
                          return (
                            <motionElem.button
                              aria-current={selected ? "true" : undefined}
                              className={cn(
                                "group relative z-20 flex w-full min-w-0 cursor-pointer flex-col gap-1.5 overflow-hidden rounded-xl border px-2.5 py-2 text-left transition-all duration-150 focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                                isHorizonNode
                                  ? "border-dashed border-app-border-strong bg-card hover:bg-popover"
                                  : isAnchor
                                    ? "border-app-border-strong bg-card shadow-xs hover:border-foreground"
                                    : "border-border bg-card hover:border-app-border-strong",
                                selected &&
                                  "border-foreground bg-popover shadow-md ring-2 ring-app-focus",
                                !inCausal && "opacity-35 hover:opacity-90",
                              )}
                              data-atlas-node-id={node.id}
                              data-causal-active={inCausal ? "true" : "false"}
                              data-selected={selected ? "true" : undefined}
                              data-testid={`atlas-node-${node.id}`}
                              key={node.id}
                              onClick={() => onSelectNode(node.id, false)}
                              ref={(el) => registerNodeRef(node.id, el)}
                              type="button"
                              whileTap={
                                reduceMotion ? undefined : { scale: 0.985 }
                              }
                            >
                              {/* Top status markers row */}
                              <div className="flex min-w-0 items-center justify-between gap-1.5">
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <NodeOrb
                                    awakened={awakening.awakened}
                                    colorVar={lineage.svgStrokeVar}
                                    isAnchor={isAnchor}
                                    isHorizon={isHorizonNode}
                                  />
                                  <span className="truncate font-mono text-[10px] text-muted-foreground tabular-nums">
                                    {node.version}
                                  </span>
                                </span>

                                <span className="flex shrink-0 items-center gap-1">
                                  {node.tier === "labs" ? (
                                    <Icon
                                      className="shrink-0 text-muted-foreground"
                                      icon={BeakerIcon}
                                      size={11}
                                    />
                                  ) : null}
                                  {node.recentDelta ? (
                                    <span
                                      aria-label={t(m.recentDeltaBadge, {
                                        version: node.version,
                                      })}
                                      className="size-1.5 shrink-0 rounded-full bg-(--app-unread)"
                                      data-testid={`atlas-delta-dot-${node.id}`}
                                    />
                                  ) : null}
                                </span>
                              </div>

                              {/* Node title */}
                              <span className="line-clamp-2 text-xs leading-snug font-medium text-foreground">
                                {t(nodeMessages.title)}
                              </span>
                            </motionElem.button>
                          );
                        })}
                      </div>
                    );
                  })}
                </section>
              );
            })}
          </div>
        </div>
      </div>

      {/* =================================================================== */}
      {/* NARROW / MOBILE CHRONOLITH VERTICAL EPOCH STREAM (< lg)             */}
      {/* =================================================================== */}
      <div
        className="flex flex-col gap-5 lg:hidden"
        data-testid="evolution-strata-mobile"
      >
        {visibleEpochs.map((epoch) => {
          const epochNodes = nodesByEpoch.get(epoch.id) ?? [];
          if (epochNodes.length === 0) return null;
          return (
            <section
              aria-label={t(epochTitleMessage(epoch.id))}
              className={cn(
                "flex flex-col gap-2.5",
                epoch.isHorizon &&
                  "rounded-2xl border border-dashed border-app-border-strong bg-muted/40 p-3.5",
              )}
              key={epoch.id}
              ref={(el) => registerEpochRef(epoch.id, el)}
            >
              <div className="flex flex-col gap-0.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-baseline gap-2">
                    <span className="font-slab text-lg font-semibold text-foreground">
                      {epoch.numeral}
                    </span>
                    <h2 className="text-sm font-semibold text-foreground">
                      {t(epochTitleMessage(epoch.id))}
                    </h2>
                  </div>
                  <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                    {epoch.versionSpan}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(epochSubtitleMessage(epoch.id))}
                </p>
              </div>

              <div className="flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {epochNodes.map((node) => {
                  const lineage = LINEAGE_BY_ID[node.lineageId];
                  const nodeMessages = getNodeMessages(node.id);
                  const selected = selectedNodeId === node.id;
                  const awakening = awakeningById[node.id] ?? {
                    awakened: false,
                    source: "none",
                  };
                  return (
                    <button
                      aria-current={selected ? "true" : undefined}
                      className={cn(
                        "flex w-full cursor-pointer items-start gap-3 px-3.5 py-3 text-left transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                        selected && "bg-muted",
                      )}
                      data-testid={`atlas-mobile-node-${node.id}`}
                      key={node.id}
                      onClick={() => onSelectNode(node.id, true)}
                      type="button"
                    >
                      <span className="mt-1 shrink-0">
                        <NodeOrb
                          awakened={awakening.awakened}
                          colorVar={lineage.svgStrokeVar}
                          isAnchor={node.prominence === "anchor"}
                          isHorizon={node.status === "horizon"}
                        />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {t(nodeMessages.title)}
                          </span>
                          {node.recentDelta ? (
                            <span
                              aria-hidden="true"
                              className="size-1.5 shrink-0 rounded-full bg-(--app-unread)"
                            />
                          ) : null}
                        </span>
                        <span className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {t(nodeMessages.summary)}
                        </span>
                        <span className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground tabular-nums">
                          <span>{node.version}</span>
                          <span>·</span>
                          <span className="font-sans">
                            {t(lineageTitleMessage(node.lineageId))}
                          </span>
                        </span>
                      </span>
                      <Icon
                        className="mt-1 shrink-0 text-muted-foreground"
                        icon={ArrowRight01Icon}
                        size={14}
                      />
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function NodeOrb({
  awakened,
  isAnchor,
  isHorizon,
  colorVar,
}: {
  readonly awakened: boolean;
  readonly isAnchor: boolean;
  readonly isHorizon: boolean;
  readonly colorVar: string;
}) {
  if (isHorizon) {
    return (
      <span
        aria-hidden="true"
        className="inline-flex size-3 items-center justify-center rounded-full border border-dashed bg-card"
        style={{ borderColor: colorVar }}
      />
    );
  }
  if (isAnchor) {
    return (
      <span
        aria-hidden="true"
        className="inline-flex size-3.5 items-center justify-center rounded-full border bg-card"
        style={{ borderColor: colorVar }}
      >
        <span
          className={cn(
            "size-1.5 rounded-full",
            !awakened && "border border-muted-foreground bg-card",
          )}
          style={awakened ? { backgroundColor: colorVar } : undefined}
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-2.5 rounded-full",
        !awakened && "border-2 bg-card",
      )}
      style={
        awakened ? { backgroundColor: colorVar } : { borderColor: colorVar }
      }
    />
  );
}
