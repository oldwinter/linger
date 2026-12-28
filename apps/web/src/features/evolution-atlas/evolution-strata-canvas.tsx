import { ArrowRight01Icon, BeakerIcon } from "@hugeicons/core-free-icons";
import { m as motionElem, useReducedMotion } from "motion/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { NodeAwakeningStatus } from "./evolution-atlas-actions";
import {
  epochSubtitleMessage,
  epochTitleMessage,
  evolutionAtlasMessages as m,
  getNodeMessages,
  lineageTaglineMessage,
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

export type CanvasVariant = "desktop" | "mobile";

export interface EvolutionStrataCanvasProps {
  readonly visibleNodes: readonly EvolutionNodeDefinition[];
  readonly selectedNodeId: string | null;
  readonly focusedPulseNodeId?: string | null;
  readonly causalClosure: CausalClosure | null;
  readonly activeLineage: EvolutionLineageId | null;
  readonly showHorizon: boolean;
  readonly awakeningById: Readonly<Record<string, NodeAwakeningStatus>>;
  readonly scrollContainerRef?: RefObject<HTMLDivElement | null>;
  readonly onSelectNode: (nodeId: string, openMobileSheet?: boolean) => void;
  readonly onToggleLineage: (lineageId: EvolutionLineageId) => void;
  readonly onSelectAllLineages: () => void;
  readonly registerEpochRef: (
    epochId: EvolutionEpochId,
    variant: CanvasVariant,
    el: HTMLElement | null,
  ) => void;
  readonly registerNodeRef?: (
    nodeId: string,
    variant: CanvasVariant,
    el: HTMLButtonElement | null,
  ) => void;
}

/**
 * Compact 6-column Orbital Strata matrix (`104px + 6 * 124px + 6 * 8px = 896px`)
 * so all 6 lineages render zero-clipping on 1440px–1573px desktop viewports
 * both with the right Specimen Inspector collapsed and expanded.
 */
const DESKTOP_MATRIX_COLUMNS = {
  gridTemplateColumns: "104px repeat(6, minmax(124px, 1fr))",
} as const;

const DESKTOP_MATRIX_MIN_WIDTH = {
  minWidth: "896px",
} as const;

const DESKTOP_FOCUSED_COLUMNS = {
  gridTemplateColumns: "128px minmax(0, 1fr)",
} as const;

let skipEvolutionStrataCanvasForTest = false;

export function setSkipEvolutionStrataCanvasForTest(skip: boolean) {
  skipEvolutionStrataCanvasForTest = skip;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    skipEvolutionStrataCanvasForTest = false;
  });
}

export function EvolutionStrataCanvas(props: EvolutionStrataCanvasProps) {
  if (import.meta.env.MODE === "test" && skipEvolutionStrataCanvasForTest) {
    return null;
  }
  return <EvolutionStrataCanvasInner {...props} />;
}

function EvolutionStrataCanvasInner({
  visibleNodes,
  selectedNodeId,
  focusedPulseNodeId = null,
  causalClosure,
  activeLineage,
  showHorizon,
  awakeningById,
  scrollContainerRef,
  onSelectNode,
  onToggleLineage,
  onSelectAllLineages,
  registerEpochRef,
  registerNodeRef,
}: EvolutionStrataCanvasProps) {
  const t = useT();
  const reduceMotion = useReducedMotion();
  const matrixRef = useRef<HTMLDivElement>(null);
  const internalScrollRef = useRef<HTMLDivElement>(null);
  const resolvedScrollRef = scrollContainerRef ?? internalScrollRef;
  const nodeElementsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [edges, setEdges] = useState<readonly MeasuredEdge[]>([]);
  const [svgSize, setSvgSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [overflowCue, setOverflowCue] = useState<{
    readonly right: boolean;
  }>({ right: false });

  // Only render epochs that actually contain matching visible nodes (never render 0-card empty rows).
  const visibleEpochs = useMemo(
    () =>
      EVOLUTION_EPOCHS.filter(
        (epoch) => showHorizon || !epoch.isHorizon,
      ).filter((epoch) =>
        visibleNodes.some((node) => node.epochId === epoch.id),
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

  const bindDesktopNodeRef = useCallback(
    (nodeId: string, element: HTMLButtonElement | null) => {
      if (element) {
        nodeElementsRef.current.set(nodeId, element);
      } else {
        nodeElementsRef.current.delete(nodeId);
      }
      registerNodeRef?.(nodeId, "desktop", element);
    },
    [registerNodeRef],
  );

  const bindMobileNodeRef = useCallback(
    (nodeId: string, element: HTMLButtonElement | null) => {
      registerNodeRef?.(nodeId, "mobile", element);
    },
    [registerNodeRef],
  );

  const updateOverflowCue = useCallback(() => {
    const scroller = resolvedScrollRef.current;
    if (!scroller || activeLineage !== null) {
      setOverflowCue((prev) => (prev.right ? { right: false } : prev));
      return;
    }
    const hasRight =
      scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft > 4;
    setOverflowCue((prev) =>
      prev.right === hasRight ? prev : { right: hasRight },
    );
  }, [activeLineage, resolvedScrollRef]);

  const measureEdges = useCallback(() => {
    updateOverflowCue();
    if (activeLineage !== null) {
      setEdges([]);
      setSvgSize({ width: 0, height: 0 });
      return;
    }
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
  }, [
    activeLineage,
    causalClosure,
    updateOverflowCue,
    visibleIdSet,
    visibleNodes,
  ]);

  useLayoutEffect(() => {
    measureEdges();
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(measureEdges);
    const container = matrixRef.current;
    const scroller = resolvedScrollRef.current;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(measureEdges);
      if (container) observer.observe(container);
      if (scroller) observer.observe(scroller);
    }
    window.addEventListener("resize", measureEdges);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", measureEdges);
    };
  }, [measureEdges, resolvedScrollRef]);

  useEffect(() => {
    const scroller = resolvedScrollRef.current;
    if (!scroller) return;
    scroller.addEventListener("scroll", updateOverflowCue, { passive: true });
    return () => scroller.removeEventListener("scroll", updateOverflowCue);
  }, [resolvedScrollRef, updateOverflowCue]);

  // Reset horizontal scroll cleanly whenever returning to full 6-lineage view.
  useLayoutEffect(() => {
    if (activeLineage === null && resolvedScrollRef.current) {
      resolvedScrollRef.current.scrollLeft = 0;
    }
  }, [activeLineage, resolvedScrollRef]);

  const focusedLineage = activeLineage ? LINEAGE_BY_ID[activeLineage] : null;

  return (
    <div className="min-w-0">
      {/* =================================================================== */}
      {/* DESKTOP ORBITAL STRATA COORDINATE MATRIX (lg+)                      */}
      {/* =================================================================== */}
      <div className="relative hidden lg:block">
        {focusedLineage ? (
          /* Single-Lineage Focused Layout: compact, zero blank columns, 1-click lineage switcher */
          <div
            className="space-y-3"
            data-focused-lineage={focusedLineage.id}
            data-testid="evolution-strata-desktop"
          >
            {/* Single sticky lineage switcher bar (no duplication!) */}
            <div
              className="sticky top-0 z-30 flex flex-wrap items-center gap-1.5 border-b border-border bg-app-canvas/95 py-2 backdrop-blur-xs"
              data-testid="evolution-focused-lineage-bar"
            >
              <button
                aria-pressed={false}
                className="cursor-pointer whitespace-nowrap rounded-lg border border-border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-app-border-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
                data-testid="lineage-column-all"
                onClick={onSelectAllLineages}
                type="button"
              >
                {t(m.filterAllLineages)}
              </button>
              {EVOLUTION_LINEAGES.map((lineage) => {
                const active = activeLineage === lineage.id;
                return (
                  <button
                    aria-pressed={active}
                    className={cn(
                      "inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                      active
                        ? "border-app-border-strong bg-card text-foreground shadow-xs"
                        : "border-border bg-card/70 text-muted-foreground hover:border-app-border-strong hover:text-foreground",
                    )}
                    data-testid={`lineage-column-${lineage.id}`}
                    key={lineage.id}
                    onClick={() => onToggleLineage(lineage.id)}
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: lineage.svgStrokeVar }}
                    />
                    <span>{t(lineageTitleMessage(lineage.id))}</span>
                    <kbd
                      aria-hidden="true"
                      className="rounded border border-border bg-background px-1 font-mono text-[10px] text-muted-foreground tabular-nums"
                    >
                      {lineage.shortcutKey}
                    </kbd>
                  </button>
                );
              })}
            </div>

            {/* Active lineage summary banner */}
            <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card/70 px-3.5 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: focusedLineage.svgStrokeVar }}
                />
                <span className="font-semibold text-foreground">
                  {t(lineageTitleMessage(focusedLineage.id))}
                </span>
                <span className="truncate text-muted-foreground">
                  {t(lineageTaglineMessage(focusedLineage.id))}
                </span>
              </div>
              <span
                className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums"
                data-testid="evolution-focused-lineage-count"
              >
                {visibleNodes.length}
              </span>
            </div>

            {/* Compact 2-column strata rows for focused lineage */}
            <div className="space-y-1">
              {visibleEpochs.map((epoch) => {
                const epochNodes = nodesByEpoch.get(epoch.id) ?? [];
                return (
                  <section
                    aria-label={t(epochTitleMessage(epoch.id))}
                    className={cn(
                      "grid gap-3 border-b py-4",
                      epoch.isHorizon
                        ? "mt-3 rounded-2xl border border-dashed border-app-border-strong bg-muted/40 px-3 py-4"
                        : "border-border",
                    )}
                    data-epoch-id={epoch.id}
                    data-horizon={epoch.isHorizon ? "true" : undefined}
                    data-testid={`epoch-section-desktop-${epoch.id}`}
                    key={epoch.id}
                    ref={(el) => registerEpochRef(epoch.id, "desktop", el)}
                    style={DESKTOP_FOCUSED_COLUMNS}
                  >
                    <EpochAxisLabel
                      count={epochNodes.length}
                      epoch={epoch}
                      sticky={false}
                    />
                    <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
                      {epochNodes.map((node) => {
                        const nodeMessages = getNodeMessages(node.id);
                        const selected = selectedNodeId === node.id;
                        const pulsing = focusedPulseNodeId === node.id;
                        const inCausal =
                          selectedNodeId === null ||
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
                              "group relative flex w-full min-w-0 cursor-pointer flex-col gap-1.5 overflow-hidden rounded-xl border px-3 py-2.5 text-left transition-[background-color,border-color,box-shadow] duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                              isHorizonNode
                                ? "border-dashed border-app-border-strong bg-card hover:bg-popover"
                                : isAnchor
                                  ? "border-app-border-strong bg-card shadow-xs hover:border-foreground"
                                  : "border-border bg-card hover:border-app-border-strong",
                              selected &&
                                "border-foreground bg-popover shadow-md ring-2 ring-app-focus",
                              pulsing && "ring-2 ring-(--app-unread)",
                              !inCausal && "opacity-45 hover:opacity-95",
                            )}
                            data-atlas-node-id={node.id}
                            data-causal-active={inCausal ? "true" : "false"}
                            data-selected={selected ? "true" : undefined}
                            data-testid={`atlas-node-${node.id}`}
                            key={node.id}
                            onClick={() => onSelectNode(node.id, false)}
                            ref={(el) => bindDesktopNodeRef(node.id, el)}
                            type="button"
                            whileTap={
                              reduceMotion ? undefined : { scale: 0.99 }
                            }
                          >
                            <div className="flex min-w-0 items-center justify-between gap-1.5">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <NodeOrb
                                  awakened={awakening.awakened}
                                  colorVar={focusedLineage.svgStrokeVar}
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
                                    aria-hidden="true"
                                    className="size-1.5 shrink-0 rounded-full bg-(--app-unread)"
                                    data-testid={`atlas-delta-dot-${node.id}`}
                                    title={t(m.recentDeltaBadge, {
                                      version: node.version,
                                    })}
                                  />
                                ) : null}
                              </span>
                            </div>
                            <span className="line-clamp-2 text-xs leading-snug font-medium text-foreground">
                              {t(nodeMessages.title)}
                            </span>
                            <span className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                              {t(nodeMessages.summary)}
                            </span>
                          </motionElem.button>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        ) : (
          /* Full 6-Lineage Panoramic Orbital Strata Matrix */
          <div className="relative">
            <div
              className="workspace-scrollbar overflow-x-auto pb-2"
              data-testid="evolution-strata-desktop"
              ref={resolvedScrollRef}
            >
              <div style={DESKTOP_MATRIX_MIN_WIDTH}>
                {/* Single deduplicated sticky 6-Lineage Coordinate Column Header */}
                <div
                  className="sticky top-0 z-30 grid gap-2 border-b border-border bg-app-canvas/95 py-2 backdrop-blur-xs"
                  data-testid="evolution-desktop-column-headers"
                  style={DESKTOP_MATRIX_COLUMNS}
                >
                  <div className="sticky left-0 z-30 flex items-center bg-app-canvas/95 pr-1">
                    <button
                      aria-pressed={activeLineage === null}
                      className="inline-flex w-full cursor-pointer items-center justify-center rounded-lg border border-app-border-strong bg-muted px-2 py-1.5 text-[11px] font-medium whitespace-nowrap text-foreground transition-colors focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
                      data-testid="lineage-column-all"
                      onClick={onSelectAllLineages}
                      type="button"
                    >
                      {t(m.filterAllLineages)}
                    </button>
                  </div>
                  {EVOLUTION_LINEAGES.map((lineage) => (
                    <button
                      aria-pressed={false}
                      className="group relative flex min-w-0 cursor-pointer items-center justify-between gap-1 rounded-lg border border-transparent bg-muted/45 px-2 py-1.5 text-left transition-colors duration-150 hover:border-border hover:bg-card focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
                      data-testid={`lineage-column-${lineage.id}`}
                      key={lineage.id}
                      onClick={() => onToggleLineage(lineage.id)}
                      title={`${t(lineageTitleMessage(lineage.id))} · ${t(lineageTaglineMessage(lineage.id))}`}
                      type="button"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: lineage.svgStrokeVar }}
                        />
                        <span className="truncate text-xs font-medium text-foreground">
                          {t(lineageTitleMessage(lineage.id))}
                        </span>
                      </span>
                      <kbd
                        aria-hidden="true"
                        className="shrink-0 rounded border border-border bg-background px-1 font-mono text-[10px] text-muted-foreground tabular-nums"
                      >
                        {lineage.shortcutKey}
                      </kbd>
                    </button>
                  ))}
                </div>

                {/* Strata Grid + SVG Causal Curve Overlay */}
                <div className="relative" ref={matrixRef}>
                  {svgSize.width > 0 && svgSize.height > 0 ? (
                    <svg
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 z-10 overflow-visible"
                      data-testid="evolution-causal-svg"
                      height={svgSize.height}
                      viewBox={`0 0 ${svgSize.width} ${svgSize.height}`}
                      width={svgSize.width}
                    >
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
                              strokeDasharray={
                                edge.isHorizon ? "5 4" : undefined
                              }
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

                  {/* Epoch Strata Rows */}
                  {visibleEpochs.map((epoch) => {
                    const epochNodes = nodesByEpoch.get(epoch.id) ?? [];
                    return (
                      <section
                        aria-label={t(epochTitleMessage(epoch.id))}
                        className={cn(
                          "relative grid gap-2 border-b py-4",
                          epoch.isHorizon
                            ? "mt-3 rounded-2xl border border-dashed border-app-border-strong bg-muted/40 px-2 py-4"
                            : "border-border",
                        )}
                        data-epoch-id={epoch.id}
                        data-horizon={epoch.isHorizon ? "true" : undefined}
                        data-testid={`epoch-section-desktop-${epoch.id}`}
                        key={epoch.id}
                        ref={(el) => registerEpochRef(epoch.id, "desktop", el)}
                        style={DESKTOP_MATRIX_COLUMNS}
                      >
                        {/* Sticky Left Geological Epoch Coordinate Axis */}
                        <EpochAxisLabel
                          count={epochNodes.length}
                          epoch={epoch}
                          sticky
                        />

                        {/* 6 Lineage Track Columns */}
                        {EVOLUTION_LINEAGES.map((lineage) => {
                          const cellNodes =
                            nodesByCell.get(`${epoch.id}:${lineage.id}`) ?? [];
                          return (
                            <div
                              className="relative flex flex-col justify-center gap-2"
                              key={lineage.id}
                              style={{ minHeight: "84px" }}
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
                                const pulsing = focusedPulseNodeId === node.id;
                                const inCausal =
                                  selectedNodeId === null ||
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
                                      "group relative z-20 flex w-full min-w-0 cursor-pointer flex-col gap-1 overflow-hidden rounded-xl border px-2 py-1.5 text-left transition-[background-color,border-color,box-shadow] duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                                      isHorizonNode
                                        ? "border-dashed border-app-border-strong bg-card hover:bg-popover"
                                        : isAnchor
                                          ? "border-app-border-strong bg-card shadow-xs hover:border-foreground"
                                          : "border-border bg-card hover:border-app-border-strong",
                                      selected &&
                                        "border-foreground bg-popover shadow-md ring-2 ring-app-focus",
                                      pulsing && "ring-2 ring-(--app-unread)",
                                      !inCausal &&
                                        "opacity-55 hover:opacity-95",
                                    )}
                                    data-atlas-node-id={node.id}
                                    data-causal-active={
                                      inCausal ? "true" : "false"
                                    }
                                    data-selected={
                                      selected ? "true" : undefined
                                    }
                                    data-testid={`atlas-node-${node.id}`}
                                    key={node.id}
                                    onClick={() => onSelectNode(node.id, false)}
                                    ref={(el) =>
                                      bindDesktopNodeRef(node.id, el)
                                    }
                                    type="button"
                                    whileTap={
                                      reduceMotion
                                        ? undefined
                                        : { scale: 0.985 }
                                    }
                                  >
                                    {/* Top status markers row */}
                                    <div className="flex min-w-0 items-center justify-between gap-1">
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
                                            aria-hidden="true"
                                            className="size-1.5 shrink-0 rounded-full bg-(--app-unread)"
                                            data-testid={`atlas-delta-dot-${node.id}`}
                                            title={t(m.recentDeltaBadge, {
                                              version: node.version,
                                            })}
                                          />
                                        ) : null}
                                      </span>
                                    </div>

                                    {/* Node title */}
                                    <span className="line-clamp-2 text-[11.5px] leading-snug font-medium text-foreground">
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

            {/* Subtle horizontal overflow fade hint only when viewport truly overflows */}
            {overflowCue.right ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-0 z-30 w-8 bg-gradient-to-l from-app-canvas to-transparent"
                data-testid="evolution-scroll-fade-right"
              />
            ) : null}
          </div>
        )}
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
              data-testid={`epoch-section-mobile-${epoch.id}`}
              key={epoch.id}
              ref={(el) => registerEpochRef(epoch.id, "mobile", el)}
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
                    {epoch.versionSpanKey
                      ? t(m[epoch.versionSpanKey])
                      : epoch.versionSpan}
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
                      ref={(el) => bindMobileNodeRef(node.id, el)}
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

function EpochAxisLabel({
  epoch,
  count,
  sticky,
}: {
  readonly epoch: (typeof EVOLUTION_EPOCHS)[number];
  readonly count: number;
  readonly sticky: boolean;
}) {
  const t = useT();
  return (
    <div
      className={cn(
        "relative z-20 flex flex-col gap-0.5 pr-2",
        sticky &&
          (epoch.isHorizon
            ? "sticky left-0 rounded-l-xl bg-muted/95 py-1 pl-1"
            : "sticky left-0 border-r border-border/50 bg-app-canvas/95 py-1"),
      )}
    >
      <div className="flex items-baseline gap-1.5">
        <span className="font-slab text-lg leading-none font-semibold text-foreground">
          {epoch.numeral}
        </span>
        <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
          {count}
        </span>
      </div>
      <h2 className="text-[11.5px] leading-snug font-semibold text-foreground">
        {t(epochTitleMessage(epoch.id))}
      </h2>
      <span className="font-mono text-[10px] leading-tight text-muted-foreground tabular-nums">
        {epoch.versionSpanKey ? t(m[epoch.versionSpanKey]) : epoch.versionSpan}
      </span>
      <span className="text-[10px] leading-tight text-muted-foreground">
        {epoch.dateSpanKey ? t(m[epoch.dateSpanKey]) : epoch.dateSpan}
      </span>
      {epoch.isHorizon ? (
        <span className="mt-1 inline-flex w-fit items-center rounded border border-dashed border-app-border-strong px-1 py-0.5 text-[9.5px] font-medium text-muted-foreground">
          {t(m.statusHorizon)}
        </span>
      ) : null}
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
