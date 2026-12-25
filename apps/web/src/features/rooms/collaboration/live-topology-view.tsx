import {
  Activity01Icon,
  Alert02Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Clock01Icon,
  GitForkIcon,
  MinusSignIcon,
  PlusSignIcon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubTeamMdDocument,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { normalizeNeedsYouInbox } from "../action-center/normalize-needs-you-inbox";
import { useRoomBackgroundTasks } from "../chat/use-room-background-tasks";
import { ActorAvatar } from "../members/actor-avatar";
import { useRoomRunStatusCollection } from "../runtime-status/use-room-run-statuses";
import {
  buildLiveTopologyGraph,
  isLiveTopologyTaskWaiting,
  isLiveTopologyTaskWorking,
  isSafeExternalHttpUrl,
  liveTopologyStateLabels,
  type LiveTopologyEdgeKind,
  type LiveTopologyExternalLink,
  type LiveTopologyNode,
  type LiveTopologyNodeState,
  type LiveTopologyTaskSummary,
} from "./live-topology-model";
import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import type { CalmStatusTone } from "../calm-status-lingerx/calm-status-model";
import { liveTopologyMessages as m } from "./live-topology.messages";

const LazyTopologyVerificationRollup = lazy(async () => ({
  default: (
    await import("../verification-rollup-lingerx/verification-rollup-mounts")
  ).TopologyVerificationRollup,
}));

const STATE_RING_CLASSES: Record<LiveTopologyNodeState, string> = {
  needs_you: "border-app-danger/80 bg-(--app-status-danger-surface)",
  working: "border-app-success/75 bg-(--app-status-success-surface)",
  waiting: "border-app-warning/75 bg-(--app-status-warning-surface)",
  idle: "border-app-border bg-app-surface",
};

function mapTopologyStateToCalmTone(
  state: LiveTopologyNodeState,
): CalmStatusTone {
  switch (state) {
    case "needs_you":
      return "error";
    case "working":
      return "running";
    case "waiting":
      return "attention";
    case "idle":
      return "idle";
  }
}

const STATE_BADGE_CLASSES: Record<LiveTopologyNodeState, string> = {
  needs_you: "bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
  working: "bg-(--app-status-success-surface) text-(--app-status-success-text)",
  waiting: "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
  idle: "bg-muted text-app-muted",
};

function edgeStroke(kind: LiveTopologyEdgeKind, active: boolean): string {
  if (active) {
    return kind === "report"
      ? "var(--app-ink)"
      : "var(--app-border-interactive)";
  }
  return kind === "sponsor"
    ? "var(--app-border-strong)"
    : kind === "handoff"
      ? "var(--app-border-interactive)"
      : "var(--app-border-strong)";
}

const MIN_ZOOM_SCALE = 0.5;
const MAX_ZOOM_SCALE = 1.25;
const ZOOM_STEP = 0.15;
const MIN_FIT_SCALE = 0.45;

export function LiveTopologyView({
  actors,
  document,
  hidden,
  onOpenProfile,
  roomId,
  tenantId,
}: {
  actors: TeamHubActorRef[];
  document: TeamHubTeamMdDocument;
  hidden: boolean;
  onOpenProfile?: (actorId: string) => void;
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [selectedActorId, setSelectedActorId] = useState<string | null>(null);
  const [canvasWidth, setCanvasWidth] = useState(380);
  const [zoomMode, setZoomMode] = useState<"actual" | "fit" | "custom">(
    "actual",
  );
  const [customScale, setCustomScale] = useState(1);
  const [scrollOverflow, setScrollOverflow] = useState({
    canScrollLeft: false,
    canScrollRight: false,
  });
  const containerRef = useRef<HTMLDivElement>(null);
  const nodeButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const { items: runStatuses } = useRoomRunStatusCollection({
    enabled: !hidden,
    roomId,
    tenantId,
  });
  const backgroundTasks = useRoomBackgroundTasks({
    client,
    enabled: !hidden,
    roomId,
    tenantId,
  });
  const workItemsQuery = useQuery({
    queryKey: ["teamhub", tenantId, "topology-work-items", roomId] as const,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/work-items", {
          params: {
            path: { tenantId },
            query: { origin_room_id: roomId, limit: 50, archived: false },
          },
        }),
      ),
    enabled: !hidden && Boolean(tenantId && roomId),
    retry: false,
    staleTime: 10_000,
  });
  const needsYouQuery = useQuery({
    queryKey: ["teamhub", tenantId, "topology-needs-you"] as const,
    queryFn: async () =>
      normalizeNeedsYouInbox(
        await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/inbox/needs-you", {
            params: { path: { tenantId } },
          }),
        ),
      ),
    enabled: !hidden && Boolean(tenantId),
    retry: false,
    staleTime: 10_000,
  });

  const workItems = workItemsQuery.data?.items;
  const needsYou = needsYouQuery.data;
  const topology = useMemo(
    () =>
      buildLiveTopologyGraph({
        document,
        actors,
        runStatuses,
        backgroundTasks,
        workItems: workItems ?? [],
        needsYou,
        roomId,
        width: canvasWidth,
        t,
      }),
    [
      actors,
      backgroundTasks,
      canvasWidth,
      document,
      needsYou,
      roomId,
      runStatuses,
      t,
      workItems,
    ],
  );
  const hasTopologyNodes = topology.nodes.length > 0;

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!hasTopologyNodes || !el) return;
    const measure = () => {
      const next = el.clientWidth;
      if (next > 0) setCanvasWidth(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasTopologyNodes]);

  const selectedNode =
    topology.nodes.find((node) => node.actorId === selectedActorId) ?? null;

  const fitScale =
    topology.width > canvasWidth && canvasWidth > 0
      ? Math.max(
          MIN_FIT_SCALE,
          Math.min(1, Number((canvasWidth / topology.width).toFixed(3))),
        )
      : 1;
  const scale =
    zoomMode === "fit" ? fitScale : zoomMode === "custom" ? customScale : 1;
  const scaledWidth = Math.ceil(topology.width * scale);
  const scaledHeight = Math.ceil(topology.height * scale);
  const isOverflowing = scaledWidth > canvasWidth + 1;
  const zoomPercent = Math.round(scale * 100);

  const updateScrollOverflow = useCallback(() => {
    const el = containerRef.current;
    let nextLeft = false;
    let nextRight = isOverflowing;
    if (el) {
      const effectiveClient = el.clientWidth > 0 ? el.clientWidth : canvasWidth;
      const effectiveScroll = Math.max(el.scrollWidth, scaledWidth);
      const overflows = effectiveScroll > effectiveClient + 1;
      nextLeft = overflows && el.scrollLeft > 2;
      nextRight =
        overflows && el.scrollLeft + effectiveClient < effectiveScroll - 2;
    }
    setScrollOverflow((prev) =>
      prev.canScrollLeft === nextLeft && prev.canScrollRight === nextRight
        ? prev
        : { canScrollLeft: nextLeft, canScrollRight: nextRight },
    );
  }, [canvasWidth, isOverflowing, scaledWidth]);

  useEffect(() => {
    updateScrollOverflow();
  }, [updateScrollOverflow]);

  function stepZoom(delta: number) {
    const next = Math.max(
      MIN_ZOOM_SCALE,
      Math.min(MAX_ZOOM_SCALE, Number((scale + delta).toFixed(2))),
    );
    setCustomScale(next);
    setZoomMode(Math.abs(next - 1) < 0.01 ? "actual" : "custom");
  }

  const telemetryLoading =
    !hidden && (workItemsQuery.isLoading || needsYouQuery.isLoading);
  const telemetryError = workItemsQuery.isError || needsYouQuery.isError;

  function focusNodeAt(index: number) {
    const target = topology.nodes[index];
    if (!target) return;
    setSelectedActorId(target.actorId);
    nodeButtonRefs.current.get(target.actorId)?.focus();
  }

  function handleNodeKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    const count = topology.nodes.length;
    if (count === 0) return;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        event.preventDefault();
        focusNodeAt((index + 1) % count);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        event.preventDefault();
        focusNodeAt((index - 1 + count) % count);
        break;
      case "Home":
        event.preventDefault();
        focusNodeAt(0);
        break;
      case "End":
        event.preventDefault();
        focusNodeAt(count - 1);
        break;
      case "Escape":
        if (selectedActorId !== null) {
          event.preventDefault();
          setSelectedActorId(null);
        }
        break;
    }
  }

  return (
    <div className="min-w-0 flex-1" data-testid="live-topology-view">
      <h3 className="mx-4 mb-2.5 mt-1 text-[15px] font-semibold leading-[1.4] text-pretty break-words text-app-ink">
        {document.task_goal}
      </h3>

      {telemetryError ? (
        <div
          className="mx-3 mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-danger/30 bg-app-danger/8 px-2.5 py-1.5 text-[11px] text-app-danger"
          role="alert"
        >
          <span>{t(m.telemetryLoadError)}</span>
          <Button
            onClick={() => {
              void workItemsQuery.refetch();
              void needsYouQuery.refetch();
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : telemetryLoading ? (
        <p className="mx-4 mb-2 text-[11px] text-app-muted" role="status">
          {t(m.telemetryLoading)}
        </p>
      ) : null}

      {/* Live execution telemetry summary strip */}
      <div className="mx-3 mb-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 font-medium text-(--app-status-success-text)">
          <Icon icon={Activity01Icon} size={11} />
          {t(m.summaryWorking, { count: topology.summary.workingCount })}
        </span>
        <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-warning-surface) px-2 py-0.5 font-medium text-(--app-status-warning-text)">
          <Icon icon={Clock01Icon} size={11} />
          {t(m.summaryWaiting, { count: topology.summary.waitingCount })}
        </span>
        {topology.summary.needsYouCount > 0 ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-danger-surface) px-2 py-0.5 font-medium text-(--app-status-danger-text)">
            <Icon icon={Alert02Icon} size={11} />
            {t(m.summaryNeedsYou, { count: topology.summary.needsYouCount })}
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-app-muted">
          {t(m.summaryActiveTasks, {
            count: topology.summary.totalActiveTasks,
          })}
        </span>
        {topology.summary.totalWorktrees > 0 ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-app-muted">
            <Icon icon={GitForkIcon} size={11} />
            {t(m.summaryWorktrees, {
              count: topology.summary.totalWorktrees,
            })}
          </span>
        ) : null}
      </div>

      {(workItems?.length ?? 0) + backgroundTasks.length >= 2 ? (
        <Suspense fallback={null}>
          <LazyTopologyVerificationRollup
            backgroundTasks={backgroundTasks}
            roomId={roomId}
            tenantId={tenantId}
            workItems={workItems ?? []}
          />
        </Suspense>
      ) : null}

      {/* Responsive SVG + interactive HTML node topology canvas */}
      <div className="mx-3 overflow-hidden rounded-xl border border-app-border">
        {topology.nodes.length > 0 ? (
          <div
            aria-label={t(m.zoomControlsLabel)}
            className="flex flex-wrap items-center justify-between gap-1.5 border-b border-app-border/70 bg-app-surface-soft/40 px-2.5 py-1.5 text-[11px] text-app-muted"
            role="toolbar"
          >
            <div className="min-w-0 flex-1">
              {scrollOverflow.canScrollLeft || scrollOverflow.canScrollRight ? (
                <span
                  className="inline-flex items-center gap-1 text-[11px] text-app-muted"
                  data-testid="live-topology-overflow-hint"
                >
                  <span>{t(m.scrollOverflowHint)}</span>
                  <Icon aria-hidden icon={ArrowRight01Icon} size={11} />
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                aria-label={t(m.zoomOut)}
                className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-md border border-app-border bg-app-surface text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-app-focus disabled:opacity-40 [@media(pointer:coarse)]:min-h-10 [@media(pointer:coarse)]:min-w-10"
                disabled={scale <= MIN_ZOOM_SCALE + 0.001}
                onClick={() => stepZoom(-ZOOM_STEP)}
                type="button"
              >
                <Icon icon={MinusSignIcon} size={12} />
              </button>
              <button
                aria-label={t(m.actualSizeAria)}
                aria-pressed={zoomMode === "actual"}
                className={`inline-flex min-h-7 items-center justify-center rounded-md border px-1.5 font-mono text-[11px] tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:min-h-10 ${
                  zoomMode === "actual"
                    ? "border-app-border-strong bg-app-surface font-medium text-app-ink"
                    : "border-app-border bg-app-surface text-app-muted hover:bg-app-hover hover:text-app-ink"
                }`}
                onClick={() => {
                  setCustomScale(1);
                  setZoomMode("actual");
                }}
                type="button"
              >
                {zoomPercent}%
              </button>
              <button
                aria-label={t(m.zoomIn)}
                className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-md border border-app-border bg-app-surface text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-app-focus disabled:opacity-40 [@media(pointer:coarse)]:min-h-10 [@media(pointer:coarse)]:min-w-10"
                disabled={scale >= MAX_ZOOM_SCALE - 0.001}
                onClick={() => stepZoom(ZOOM_STEP)}
                type="button"
              >
                <Icon icon={PlusSignIcon} size={12} />
              </button>
              <button
                aria-label={t(m.fitToWidthAria)}
                aria-pressed={zoomMode === "fit"}
                className={`inline-flex min-h-7 items-center justify-center rounded-md border px-2 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:min-h-10 ${
                  zoomMode === "fit"
                    ? "border-app-ink bg-app-ink text-app-surface"
                    : "border-app-border bg-app-surface text-app-ink hover:bg-app-hover"
                }`}
                onClick={() =>
                  setZoomMode((current) =>
                    current === "fit" ? "actual" : "fit",
                  )
                }
                type="button"
              >
                {t(m.fitToWidth)}
              </button>
            </div>
          </div>
        ) : null}
        {topology.nodes.length === 0 ? (
          <p
            className="px-4 py-8 text-center text-xs text-app-muted"
            role="status"
          >
            {t(m.emptyTopology)}
          </p>
        ) : (
          <div
            className="relative"
            data-scroll-overflow={
              scrollOverflow.canScrollLeft || scrollOverflow.canScrollRight
                ? "true"
                : "false"
            }
          >
            {scrollOverflow.canScrollLeft ? (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-linear-to-r from-app-surface/90 to-transparent"
                data-testid="live-topology-overflow-left"
              />
            ) : null}
            {scrollOverflow.canScrollRight ? (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-linear-to-l from-app-surface/90 to-transparent"
                data-testid="live-topology-overflow-right"
              />
            ) : null}
            <div
              aria-label={t(m.canvasLabel)}
              className="workspace-scrollbar overflow-x-auto overflow-y-hidden"
              onScroll={updateScrollOverflow}
              ref={containerRef}
              role="group"
            >
              <div
                className="relative mx-auto"
                data-scale={String(scale)}
                data-testid="live-topology-canvas"
                style={{ width: scaledWidth, height: scaledHeight }}
              >
                <div
                  className="relative"
                  style={{
                    width: topology.width,
                    height: topology.height,
                    transform: scale === 1 ? undefined : `scale(${scale})`,
                    transformOrigin: "top left",
                  }}
                >
                  <svg
                    aria-hidden
                    className="pointer-events-none absolute inset-0 overflow-visible"
                    fill="none"
                    height={topology.height}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    viewBox={`0 0 ${topology.width} ${topology.height}`}
                    width={topology.width}
                  >
                    {topology.paths.map((edge) => {
                      const focused =
                        !selectedNode ||
                        edge.from === selectedNode.actorId ||
                        edge.to === selectedNode.actorId;
                      return (
                        <g
                          data-edge-active={edge.active ? "true" : undefined}
                          data-edge-kind={edge.kind}
                          key={edge.id}
                          opacity={focused ? (edge.active ? 1 : 0.72) : 0.2}
                          stroke={edgeStroke(edge.kind, edge.active)}
                          strokeWidth={edge.active ? 1.75 : 1.25}
                        >
                          <path
                            d={edge.d}
                            strokeDasharray={
                              edge.kind === "report"
                                ? "3 3.5"
                                : edge.kind === "sponsor"
                                  ? "2 2.5"
                                  : undefined
                            }
                          />
                          <path d={edge.arrow} strokeWidth={1.4} />
                        </g>
                      );
                    })}
                  </svg>

                  {topology.nodes.map((node, index) => {
                    const selected = selectedNode?.actorId === node.actorId;
                    const statusLabel = t(liveTopologyStateLabels[node.state]);
                    return (
                      <button
                        aria-label={t(m.nodeAriaLabel, {
                          name: node.name,
                          role: node.roleLabel,
                          status: statusLabel,
                        })}
                        aria-pressed={selected}
                        className={`absolute flex flex-col justify-between rounded-xl border px-2.5 py-2 text-left transition-shadow focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus ${STATE_RING_CLASSES[node.state]} ${
                          selected
                            ? "shadow-[0_0_0_2px_var(--app-ink)]"
                            : "hover:shadow-[0_0_0_1.5px_var(--app-border-strong)]"
                        }`}
                        data-actor-id={node.actorId}
                        data-live-state={node.state}
                        key={node.actorId}
                        onClick={() =>
                          setSelectedActorId(selected ? null : node.actorId)
                        }
                        onKeyDown={(event) => handleNodeKeyDown(event, index)}
                        ref={(el) => {
                          if (el) {
                            nodeButtonRefs.current.set(node.actorId, el);
                          } else {
                            nodeButtonRefs.current.delete(node.actorId);
                          }
                        }}
                        style={{
                          left: node.x - topology.nodeWidth / 2,
                          top: node.y - topology.nodeHeight / 2,
                          width: topology.nodeWidth,
                          height: topology.nodeHeight,
                        }}
                        type="button"
                      >
                        <div className="flex items-center gap-2">
                          <ActorAvatar
                            actorId={node.actorId}
                            kind={node.kind}
                            name={node.name}
                            size="xs"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-semibold leading-tight text-app-ink">
                              {node.name}
                            </p>
                            <p className="truncate text-[10px] leading-tight text-app-muted">
                              {node.roleLabel}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center justify-between gap-1 text-[10px]">
                          <span className="inline-flex items-center gap-1 truncate font-medium text-app-body">
                            <CalmStatusDot
                              tone={mapTopologyStateToCalmTone(node.state)}
                            />
                            {statusLabel}
                          </span>
                          {node.activeTaskCount > 0 ||
                          node.worktreeCount > 0 ? (
                            <span className="shrink-0 rounded bg-background/80 px-1 py-px font-mono text-[10px] text-app-muted">
                              {node.activeTaskCount}
                              {node.worktreeCount > 0
                                ? `/${node.worktreeCount}w`
                                : ""}
                            </span>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        <div
          aria-label={t(m.legendLabel)}
          className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-app-surface-soft/40 px-3 py-1.5 text-[11px] text-app-muted"
          role="group"
        >
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full bg-app-success" />
            {t(m.statusWorking)}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full bg-app-warning" />
            {t(m.statusWaiting)}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full bg-app-danger" />
            {t(m.statusNeedsYou)}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full bg-app-border-strong" />
            {t(m.statusIdle)}
          </span>
          <span className="inline-flex items-center gap-1">
            <svg aria-hidden className="h-2 w-4" viewBox="0 0 16 8">
              <line
                stroke="currentColor"
                strokeWidth="1.5"
                x1="0"
                x2="16"
                y1="4"
                y2="4"
              />
            </svg>
            {t(m.legendHandoff)}
          </span>
          <span className="inline-flex items-center gap-1">
            <svg aria-hidden className="h-2 w-4" viewBox="0 0 16 8">
              <line
                stroke="currentColor"
                strokeDasharray="3 2.5"
                strokeWidth="1.5"
                x1="0"
                x2="16"
                y1="4"
                y2="4"
              />
            </svg>
            {t(m.legendReport)}
          </span>
          <span className="inline-flex items-center gap-1">
            <svg aria-hidden className="h-2 w-4" viewBox="0 0 16 8">
              <line
                stroke="currentColor"
                strokeDasharray="1.5 2"
                strokeWidth="1.5"
                x1="0"
                x2="16"
                y1="4"
                y2="4"
              />
            </svg>
            {t(m.legendSponsor)}
          </span>
        </div>
      </div>

      {/* Interactive inspector for selected node */}
      <div
        aria-live="polite"
        className="px-4 pb-4 pt-3.5 text-xs leading-5"
        data-testid="live-topology-inspector"
      >
        {selectedNode ? (
          <TopologyNodeInspector
            allNodes={topology.nodes}
            edges={topology.edges}
            node={selectedNode}
            onOpenProfile={onOpenProfile}
            onSelectActor={(actorId) => {
              setSelectedActorId(actorId);
              nodeButtonRefs.current.get(actorId)?.focus();
            }}
          />
        ) : (
          <p className="text-center text-app-subtle">{t(m.selectNodePrompt)}</p>
        )}
      </div>
    </div>
  );
}

function TopologyNodeInspector({
  allNodes,
  edges,
  node,
  onOpenProfile,
  onSelectActor,
}: {
  allNodes: readonly LiveTopologyNode[];
  edges: ReadonlyArray<{
    from: string;
    to: string;
    kind: LiveTopologyEdgeKind;
  }>;
  node: LiveTopologyNode;
  onOpenProfile?: (actorId: string) => void;
  onSelectActor?: (actorId: string) => void;
}) {
  const t = useT();
  const nameOf = (id: string) =>
    allNodes.find((item) => item.actorId === id)?.name ?? id;
  const incoming = edges.filter((edge) => edge.to === node.actorId);
  const outgoing = edges.filter((edge) => edge.from === node.actorId);

  return (
    <div className="space-y-3 rounded-xl border border-app-border bg-app-surface-soft/30 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <ActorAvatar
            actorId={node.actorId}
            kind={node.kind}
            name={node.name}
            size="sm"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h4 className="truncate text-sm font-semibold text-app-ink">
                {node.name}
              </h4>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${STATE_BADGE_CLASSES[node.state]}`}
              >
                {t(liveTopologyStateLabels[node.state])}
              </span>
            </div>
            <p className="text-[11px] text-app-muted">{node.roleLabel}</p>
          </div>
        </div>
        {node.kind === "agent" && onOpenProfile ? (
          <Button
            onClick={() => onOpenProfile(node.actorId)}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={UserIcon} size={12} />
            {t(m.openProfile)}
            <Icon icon={ArrowRight01Icon} size={12} />
          </Button>
        ) : null}
      </div>

      <p className="whitespace-pre-wrap break-words text-xs text-app-body">
        {node.roleDescription?.trim() || t(m.noRoleDefined)}
      </p>

      {node.needsYouCount > 0 ? (
        <p className="rounded-lg bg-app-danger/10 px-2.5 py-1.5 text-xs font-medium text-app-danger">
          {t(m.pendingDecisionsCount, { count: node.needsYouCount })}
        </p>
      ) : null}

      <div className="grid gap-1.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="w-24 shrink-0 text-app-subtle">
            {t(m.receivesFrom)}
          </span>
          {incoming.length > 0 ? (
            incoming.map((edge) => {
              const targetName = nameOf(edge.from);
              return (
                <button
                  aria-label={t(m.selectNeighborNode, { name: targetName })}
                  className="inline-flex min-h-7 items-center rounded-md bg-app-sidebar px-2 py-0.5 text-app-body transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:min-h-10"
                  key={`in-${edge.from}-${edge.kind}`}
                  onClick={() => onSelectActor?.(edge.from)}
                  type="button"
                >
                  {targetName}
                </button>
              );
            })
          ) : (
            <span className="text-app-subtle">{t(m.none)}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="w-24 shrink-0 text-app-subtle">{t(m.sendsTo)}</span>
          {outgoing.length > 0 ? (
            outgoing.map((edge) => {
              const targetName = nameOf(edge.to);
              return (
                <button
                  aria-label={t(m.selectNeighborNode, { name: targetName })}
                  className="inline-flex min-h-7 items-center rounded-md bg-app-sidebar px-2 py-0.5 text-app-body transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:min-h-10"
                  key={`out-${edge.to}-${edge.kind}`}
                  onClick={() => onSelectActor?.(edge.to)}
                  type="button"
                >
                  {targetName}
                </button>
              );
            })
          ) : (
            <span className="text-app-subtle">{t(m.none)}</span>
          )}
        </div>
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <h5 className="text-[11px] font-semibold text-app-ink">
            {t(m.activeTasksHeading)}
          </h5>
          <div className="flex items-center gap-1.5 text-[10px] text-app-muted">
            <span>{t(m.taskCountBadge, { count: node.activeTaskCount })}</span>
            {node.worktreeCount > 0 ? (
              <span>
                · {t(m.worktreeCountBadge, { count: node.worktreeCount })}
              </span>
            ) : null}
          </div>
        </div>
        {node.tasks.length > 0 ? (
          <ul className="space-y-1.5">
            {node.tasks.map((task) => (
              <TaskSummaryRow key={task.id} task={task} />
            ))}
          </ul>
        ) : (
          <p className="text-[11px] text-app-subtle">{t(m.noActiveTasks)}</p>
        )}
      </div>
    </div>
  );
}

function resolveSafeTaskLinks(
  task: LiveTopologyTaskSummary,
  fallbackLabel: string,
): LiveTopologyExternalLink[] {
  const safeLinks: LiveTopologyExternalLink[] = [];
  const seen = new Set<string>();
  for (const link of task.externalLinks ?? []) {
    if (!isSafeExternalHttpUrl(link.url)) continue;
    const url = link.url.trim();
    if (seen.has(url)) continue;
    seen.add(url);
    safeLinks.push({
      kind: link.kind,
      label: link.label.trim() || fallbackLabel,
      url,
    });
  }
  if (safeLinks.length === 0 && isSafeExternalHttpUrl(task.externalUrl)) {
    const url = task.externalUrl.trim();
    safeLinks.push({
      kind: "url",
      label: fallbackLabel,
      url,
    });
  }
  return safeLinks;
}

function TaskSummaryRow({ task }: { task: LiveTopologyTaskSummary }) {
  const t = useT();
  const stateLabel = isLiveTopologyTaskWaiting(task)
    ? t(m.taskStateWaiting)
    : isLiveTopologyTaskWorking(task)
      ? t(m.taskStateInProgress)
      : task.state === "resolved"
        ? t(m.taskStateResolved)
        : t(m.taskStateOpen);
  const safeExternalLinks = resolveSafeTaskLinks(task, t(m.openExternalLink));
  return (
    <li className="rounded-lg border border-app-border bg-app-surface px-2.5 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-medium text-app-ink">{task.title}</span>
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-app-muted">
          {stateLabel}
        </span>
      </div>
      {task.waitReason ? (
        <p className="mt-0.5 text-[11px] text-(--app-status-warning-text)">
          {t(m.waitReasonLabel, { reason: task.waitReason })}
        </p>
      ) : null}
      {task.worktrees.length > 0 || safeExternalLinks.length > 0 ? (
        <div className="mt-1 flex flex-wrap gap-1">
          {task.worktrees.map((wt) => (
            <span
              className="inline-flex max-w-full items-center gap-1 break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-app-body"
              key={wt}
            >
              <Icon icon={GitForkIcon} size={10} />
              {wt}
            </span>
          ))}
          {safeExternalLinks.map((link) => (
            <a
              aria-label={t(m.openExternalLinkAria, { label: link.label })}
              className="inline-flex min-h-6 max-w-full items-center gap-1 rounded border border-app-border bg-app-surface-soft/70 px-1.5 py-0.5 text-[10px] font-medium text-app-ink transition-colors hover:border-app-border-strong hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:min-h-8"
              href={link.url}
              key={link.url}
              rel="noopener noreferrer"
              target="_blank"
              title={link.url}
            >
              <span className="truncate">{link.label}</span>
              <Icon
                aria-hidden
                className="shrink-0 text-app-muted"
                icon={ArrowUpRight01Icon}
                size={10}
              />
            </a>
          ))}
        </div>
      ) : null}
    </li>
  );
}
