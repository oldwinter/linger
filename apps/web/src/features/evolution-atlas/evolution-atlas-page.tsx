import {
  ArrowLeft01Icon,
  Cancel01Icon,
  Orbit01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { domAnimation, LazyMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { readModuleActivity } from "@/features/desktop-update/release-unbox-model";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  executeAtlasAction,
  resolveNodeAwakening,
  type NodeAwakeningStatus,
} from "./evolution-atlas-actions";
import {
  markEvolutionAtlasSeen,
  readExploredNodeState,
  recordExploredNode,
  toggleExploredNode,
} from "./evolution-atlas-storage";
import {
  evolutionAtlasMessages as m,
  getNodeMessages,
  lineageTitleMessage,
} from "./evolution-atlas.messages";
import { EvolutionGenesisStrip } from "./evolution-genesis-strip";
import {
  EVOLUTION_EPOCHS,
  EVOLUTION_LINEAGES,
  EVOLUTION_NODES,
  NODE_BY_ID,
  computeCausalClosure,
  resolveCurrentVersionTag,
  type EvolutionEpochId,
  type EvolutionLineageId,
  type EvolutionNodeDefinition,
} from "./evolution-manifest";
import { EvolutionSpecimenInspector } from "./evolution-specimen-drawer";
import { EvolutionStrataCanvas } from "./evolution-strata-canvas";

const DEFAULT_SELECTED_NODE_ID = "network-activity-telemetry";

interface DesktopVersionHost {
  readonly version?: string;
  readonly update?: {
    readonly getInfo?: () => Promise<{ readonly appVersion?: string }>;
  };
  readonly about?: {
    readonly getInfo?: () => Promise<{ readonly appVersion?: string }>;
  };
}

function getDesktopVersionHost(): DesktopVersionHost | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { lingerDesktop?: DesktopVersionHost }).lingerDesktop;
}

function readDesktopVersion(): string | undefined {
  const host = getDesktopVersionHost();
  return typeof host?.version === "string" ? host.version : undefined;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

/**
 * LingerX Evolution Atlas (`/t/:tenantId/evolution`):
 * Native, lazy-loaded Orbital Strata map charting LingerX's 30-day fork
 * evolution from `simplexai-labs/linger @ edc9f5de` through v0.5.0, main,
 * and the dashed upcoming Horizon.
 */
export function EvolutionAtlasPage() {
  const t = useT();
  const navigate = useNavigate();
  const { tenantId = "" } = useParams();
  const labs = useExperimentalFeaturesControl();

  const [query, setQuery] = useState("");
  const [activeLineage, setActiveLineage] = useState<EvolutionLineageId | null>(
    null,
  );
  const [recentOnly, setRecentOnly] = useState(false);
  const [showHorizon, setShowHorizon] = useState(true);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    DEFAULT_SELECTED_NODE_ID,
  );
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [exploredState, setExploredState] = useState(() =>
    readExploredNodeState(),
  );
  const [moduleActivity] = useState(() => readModuleActivity());
  const [runningVersion, setRunningVersion] = useState<string | undefined>(() =>
    readDesktopVersion(),
  );

  const searchInputRef = useRef<HTMLInputElement>(null);
  const epochRefs = useRef<Map<EvolutionEpochId, HTMLElement>>(new Map());

  // Resolve the active app bundle version when Desktop's 2+1 updater reports
  // a newer bundle than the Electron shell version.
  useEffect(() => {
    const host = getDesktopVersionHost();
    const fetchInfo = host?.update?.getInfo ?? host?.about?.getInfo;
    if (typeof fetchInfo !== "function") return;
    let active = true;
    void fetchInfo()
      .then((info) => {
        if (!active) return;
        const appVer =
          typeof info?.appVersion === "string" ? info.appVersion.trim() : "";
        if (appVer) setRunningVersion(appVer);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const currentVersionTag = useMemo(
    () => resolveCurrentVersionTag(runningVersion),
    [runningVersion],
  );

  // Acknowledge the current atlas edition once visited so the subtle coral
  // pulse dot in AccountMenu clears cleanly.
  useEffect(() => {
    markEvolutionAtlasSeen(runningVersion);
  }, [runningVersion]);

  const registerEpochRef = useCallback(
    (epochId: EvolutionEpochId, element: HTMLElement | null) => {
      if (element) epochRefs.current.set(epochId, element);
      else epochRefs.current.delete(epochId);
    },
    [],
  );

  const visibleNodes = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    return EVOLUTION_NODES.filter((node) => {
      if (!showHorizon && node.status === "horizon") return false;
      if (recentOnly && !node.recentDelta && node.status !== "horizon") {
        return false;
      }
      if (activeLineage && node.lineageId !== activeLineage) return false;
      if (!normalizedQuery) return true;

      const nodeMessages = getNodeMessages(node.id);
      const haystack = [
        t(nodeMessages.title),
        t(nodeMessages.summary),
        t(nodeMessages.before),
        t(nodeMessages.after),
        node.version,
        node.id,
        ...node.prs.map((pr) => `#${pr}`),
        ...node.commits,
      ]
        .join(" ")
        .toLocaleLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [activeLineage, query, recentOnly, showHorizon, t]);

  const effectiveSelectedId = useMemo(() => {
    if (
      selectedNodeId &&
      visibleNodes.some((node) => node.id === selectedNodeId)
    ) {
      return selectedNodeId;
    }
    return visibleNodes[0]?.id ?? null;
  }, [selectedNodeId, visibleNodes]);

  const selectedNode = effectiveSelectedId
    ? (NODE_BY_ID[effectiveSelectedId] ?? null)
    : null;

  const causalClosure = useMemo(
    () =>
      effectiveSelectedId
        ? computeCausalClosure(effectiveSelectedId, visibleNodes)
        : null,
    [effectiveSelectedId, visibleNodes],
  );

  const awakeningById = useMemo(() => {
    const record: Record<string, NodeAwakeningStatus> = {};
    for (const node of EVOLUTION_NODES) {
      record[node.id] = resolveNodeAwakening(node, {
        exploredState,
        moduleActivity,
        isLabEnabled: labs.isRawEnabled,
      });
    }
    return record;
  }, [exploredState, labs.isRawEnabled, moduleActivity]);

  const { awakenedCount, totalLandedCount } = useMemo(() => {
    let landed = 0;
    let awakened = 0;
    for (const node of EVOLUTION_NODES) {
      if (node.status === "horizon") continue;
      landed += 1;
      if (awakeningById[node.id]?.awakened) awakened += 1;
    }
    return { awakenedCount: awakened, totalLandedCount: landed };
  }, [awakeningById]);

  const hasActiveFilters =
    Boolean(query.trim()) ||
    activeLineage !== null ||
    recentOnly ||
    !showHorizon;

  const handleResetFilters = useCallback(() => {
    setQuery("");
    setActiveLineage(null);
    setRecentOnly(false);
    setShowHorizon(true);
  }, []);

  const handleToggleLineage = useCallback((lineageId: EvolutionLineageId) => {
    setActiveLineage((current) => (current === lineageId ? null : lineageId));
  }, []);

  const handleSelectNode = useCallback(
    (nodeId: string, openMobileSheet = false) => {
      setSelectedNodeId(nodeId);
      if (openMobileSheet) setMobileInspectorOpen(true);
    },
    [],
  );

  const handleJumpEpoch = useCallback(
    (epochId: EvolutionEpochId) => {
      const target = epochRefs.current.get(epochId);
      if (target && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      const firstInEpoch = visibleNodes.find(
        (node) => node.epochId === epochId,
      );
      if (firstInEpoch) setSelectedNodeId(firstInEpoch.id);
    },
    [visibleNodes],
  );

  const handleRecordExplored = useCallback((nodeId: string) => {
    setExploredState(recordExploredNode(nodeId));
  }, []);

  const handleToggleExplored = useCallback(
    (nodeId: string, currentlyExplored: boolean) => {
      setExploredState(toggleExploredNode(nodeId, currentlyExplored));
    },
    [],
  );

  const handleTriggerAction = useCallback(
    (node: EvolutionNodeDefinition) => {
      setMobileInspectorOpen(false);
      executeAtlasAction(node, {
        tenantId,
        navigate: (to) => {
          void navigate(to);
        },
        onRecordExplored: handleRecordExplored,
        labs,
      });
    },
    [handleRecordExplored, labs, navigate, tenantId],
  );

  const handleBack = useCallback(() => {
    if (typeof window !== "undefined" && window.history.length > 1) {
      void navigate(-1);
      return;
    }
    void navigate(tenantId ? `/t/${encodeURIComponent(tenantId)}/rooms` : "/");
  }, [navigate, tenantId]);

  // Raycast-grade keyboard navigation across the 2D strata grid.
  useEffect(() => {
    const epochOrder = new Map(
      EVOLUTION_EPOCHS.map((epoch, index) => [epoch.id, index]),
    );
    const lineageOrder = new Map(
      EVOLUTION_LINEAGES.map((lineage, index) => [lineage.id, index]),
    );

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) {
        return;
      }

      if (event.key === "Escape") {
        if (mobileInspectorOpen) {
          event.preventDefault();
          setMobileInspectorOpen(false);
          return;
        }
        if (isTypingTarget(event.target)) {
          (event.target as HTMLElement).blur();
          return;
        }
        if (hasActiveFilters) {
          event.preventDefault();
          handleResetFilters();
        }
        return;
      }

      if (isTypingTarget(event.target)) return;

      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (event.key >= "1" && event.key <= "6") {
        const lineage = EVOLUTION_LINEAGES[Number(event.key) - 1];
        if (lineage) {
          event.preventDefault();
          handleToggleLineage(lineage.id);
        }
        return;
      }

      if (visibleNodes.length === 0) return;

      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight"
      ) {
        event.preventDefault();
        const currentIndex = effectiveSelectedId
          ? visibleNodes.findIndex((node) => node.id === effectiveSelectedId)
          : -1;
        if (currentIndex < 0) {
          setSelectedNodeId(visibleNodes[0]!.id);
          return;
        }

        const current = visibleNodes[currentIndex]!;
        const currentEpoch = epochOrder.get(current.epochId) ?? 0;
        const currentCol = lineageOrder.get(current.lineageId) ?? 0;

        if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
          const delta = event.key === "ArrowRight" ? 1 : -1;
          const sameEpochSorted = visibleNodes
            .filter((node) => node.epochId === current.epochId)
            .sort(
              (a, b) =>
                (lineageOrder.get(a.lineageId) ?? 0) -
                (lineageOrder.get(b.lineageId) ?? 0),
            );
          const pos = sameEpochSorted.findIndex(
            (node) => node.id === current.id,
          );
          const nextInEpoch = sameEpochSorted[pos + delta];
          if (nextInEpoch) {
            setSelectedNodeId(nextInEpoch.id);
            return;
          }
          const linear = visibleNodes[currentIndex + delta];
          if (linear) setSelectedNodeId(linear.id);
          return;
        }

        const dir = event.key === "ArrowDown" ? 1 : -1;
        // Prefer same lineage moving up/down across epochs, else nearest epoch row.
        const sameLineage = visibleNodes.filter(
          (node) => node.lineageId === current.lineageId,
        );
        const posInLineage = sameLineage.findIndex(
          (node) => node.id === current.id,
        );
        const nextInLineage = sameLineage[posInLineage + dir];
        if (nextInLineage) {
          setSelectedNodeId(nextInLineage.id);
          return;
        }
        const candidateEpochNodes = visibleNodes.filter((node) => {
          const eIdx = epochOrder.get(node.epochId) ?? 0;
          return dir > 0 ? eIdx > currentEpoch : eIdx < currentEpoch;
        });
        if (candidateEpochNodes.length > 0) {
          candidateEpochNodes.sort((a, b) => {
            const eDiff =
              Math.abs((epochOrder.get(a.epochId) ?? 0) - currentEpoch) -
              Math.abs((epochOrder.get(b.epochId) ?? 0) - currentEpoch);
            if (eDiff !== 0) return eDiff;
            return (
              Math.abs((lineageOrder.get(a.lineageId) ?? 0) - currentCol) -
              Math.abs((lineageOrder.get(b.lineageId) ?? 0) - currentCol)
            );
          });
          setSelectedNodeId(candidateEpochNodes[0]!.id);
        }
        return;
      }

      if (
        event.key === "Enter" &&
        selectedNode &&
        !(event.target instanceof HTMLButtonElement) &&
        !(event.target instanceof HTMLAnchorElement)
      ) {
        event.preventDefault();
        handleTriggerAction(selectedNode);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    effectiveSelectedId,
    handleResetFilters,
    handleToggleLineage,
    handleTriggerAction,
    hasActiveFilters,
    mobileInspectorOpen,
    selectedNode,
    visibleNodes,
  ]);

  return (
    <LazyMotion features={domAnimation}>
      <main
        aria-label={t(m.pageTitle)}
        className="flex h-full min-h-0 flex-1 flex-col bg-app-canvas text-app-ink"
        data-testid="evolution-atlas-page"
      >
        {/* Compact Precision Top Chrome */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-app-surface/95 px-4 py-2.5 md:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              data-testid="evolution-atlas-back"
              onClick={handleBack}
              size="compact"
              tone="ghost"
            >
              <Icon icon={ArrowLeft01Icon} size={15} />
              <span>{t(m.backButton)}</span>
            </Button>
            <span aria-hidden="true" className="h-4 w-px bg-border" />
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground shadow-xs">
                <Icon icon={Orbit01Icon} size={15} />
              </span>
              <div className="min-w-0">
                <h1 className="truncate text-sm leading-tight font-semibold tracking-tight text-foreground">
                  {t(m.pageTitle)}
                </h1>
                <p className="hidden truncate text-[11px] text-muted-foreground sm:block">
                  {t(m.pageSubtitle)}
                </p>
              </div>
            </div>
          </div>

          {/* Search + Delta / Horizon Filter Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex items-center">
              <Icon
                className="pointer-events-none absolute left-2.5 text-muted-foreground"
                icon={Search01Icon}
                size={13}
              />
              <input
                aria-label={t(m.searchAriaLabel)}
                className="h-8 w-44 rounded-lg border border-border bg-card pr-7 pl-7 text-xs text-foreground placeholder:text-app-placeholder focus:border-app-field-focus focus:ring-2 focus:ring-ring focus:outline-none sm:w-56"
                data-testid="evolution-atlas-search"
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t(m.searchPlaceholder)}
                ref={searchInputRef}
                type="search"
                value={query}
              />
              {query ? (
                <button
                  aria-label={t(m.clearFilters)}
                  className="absolute right-2 inline-flex size-4 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  data-voice-risk="confirm"
                  onClick={() => setQuery("")}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={11} />
                </button>
              ) : (
                <kbd
                  aria-hidden="true"
                  className="pointer-events-none absolute right-2 rounded border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground"
                >
                  /
                </kbd>
              )}
            </div>

            <button
              aria-pressed={recentOnly}
              className={cn(
                "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                recentOnly
                  ? "border-app-border-strong bg-muted text-foreground"
                  : "border-border bg-card text-muted-foreground hover:border-app-border-strong hover:text-foreground",
              )}
              data-testid="evolution-filter-delta"
              onClick={() => setRecentOnly((prev) => !prev)}
              type="button"
            >
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-(--app-unread)"
              />
              <span>{t(m.filterRecentDelta)}</span>
            </button>

            <button
              aria-pressed={showHorizon}
              className={cn(
                "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-dashed px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                showHorizon
                  ? "border-app-border-strong bg-muted text-foreground"
                  : "border-border bg-card text-muted-foreground hover:border-app-border-strong hover:text-foreground",
              )}
              data-testid="evolution-filter-horizon"
              onClick={() => setShowHorizon((prev) => !prev)}
              type="button"
            >
              <span>{t(m.filterHorizon)}</span>
            </button>

            {hasActiveFilters ? (
              <Button
                data-testid="evolution-reset-filters"
                data-voice-risk="confirm"
                onClick={handleResetFilters}
                size="compact"
                tone="ghost"
              >
                {t(m.clearFilters)}
              </Button>
            ) : null}
          </div>
        </header>

        {/* Main Split Workspace: Left Scrollable Strata Canvas + Right Specimen Inspector */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="workspace-scrollbar min-h-0 min-w-0 flex-1 space-y-5 overflow-y-auto px-4 pb-6 md:px-6">
            <div className="pt-5">
              <EvolutionGenesisStrip
                activeEpochId={selectedNode?.epochId}
                awakenedCount={awakenedCount}
                currentVersionTag={currentVersionTag}
                onJumpEpoch={handleJumpEpoch}
                showHorizon={showHorizon}
                totalLandedCount={totalLandedCount}
              />
            </div>

            {/* Responsive wrapping lineage chip filter bar (full labels at all desktop & mobile widths) */}
            <div
              className="flex flex-wrap items-center gap-1.5"
              data-testid="evolution-lineage-filter-bar"
            >
              <button
                aria-pressed={activeLineage === null}
                className={cn(
                  "cursor-pointer whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                  activeLineage === null
                    ? "border-app-border-strong bg-muted text-foreground"
                    : "border-border bg-card text-muted-foreground hover:border-app-border-strong hover:text-foreground",
                )}
                data-testid="evolution-lineage-chip-all"
                onClick={() => setActiveLineage(null)}
                type="button"
              >
                {t(m.filterAllLineages)}
              </button>
              {EVOLUTION_LINEAGES.map((lineage) => {
                const active = activeLineage === lineage.id;
                const dimmed = activeLineage !== null && !active;
                return (
                  <button
                    aria-pressed={active}
                    className={cn(
                      "inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                      active
                        ? "border-app-border-strong bg-muted text-foreground shadow-xs"
                        : "border-border bg-card text-muted-foreground hover:border-app-border-strong hover:text-foreground",
                      dimmed && "opacity-60 hover:opacity-100",
                    )}
                    data-testid={`evolution-lineage-chip-${lineage.id}`}
                    key={lineage.id}
                    onClick={() => handleToggleLineage(lineage.id)}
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
                      className="hidden rounded border border-border bg-background px-1 font-mono text-[10px] text-muted-foreground tabular-nums lg:inline"
                    >
                      {lineage.shortcutKey}
                    </kbd>
                  </button>
                );
              })}
            </div>

            {visibleNodes.length > 0 ? (
              <EvolutionStrataCanvas
                activeLineage={activeLineage}
                awakeningById={awakeningById}
                causalClosure={causalClosure}
                onSelectNode={handleSelectNode}
                onToggleLineage={handleToggleLineage}
                registerEpochRef={registerEpochRef}
                selectedNodeId={effectiveSelectedId}
                showHorizon={showHorizon}
                visibleNodes={visibleNodes}
              />
            ) : (
              <div
                className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-card px-6 py-12 text-center"
                data-testid="evolution-empty-state"
              >
                <p className="text-sm font-medium text-foreground">
                  {t(m.emptyFilterTitle)}
                </p>
                <p className="max-w-sm text-xs text-muted-foreground">
                  {t(m.emptyFilterDescription)}
                </p>
                <Button
                  data-voice-risk="confirm"
                  onClick={handleResetFilters}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.clearFilters)}
                </Button>
              </div>
            )}

            {/* Quiet footer keyboard legend + Horizon disclaimer */}
            <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 pb-4 text-[11px] text-muted-foreground">
              <span>{t(m.horizonDisclaimer)}</span>
              <span className="hidden font-mono lg:inline">
                {t(m.keyboardLegend)}
              </span>
            </footer>
          </div>

          <EvolutionSpecimenInspector
            awakening={
              selectedNode
                ? (awakeningById[selectedNode.id] ?? {
                    awakened: false,
                    source: "none",
                  })
                : { awakened: false, source: "none" }
            }
            isLabEnabled={labs.isRawEnabled}
            isSimpleMode={labs.isSimpleMode}
            mobileOpen={mobileInspectorOpen}
            node={selectedNode}
            onCloseMobile={() => setMobileInspectorOpen(false)}
            onSelectNode={(id) => handleSelectNode(id, false)}
            onToggleExplored={handleToggleExplored}
            onTriggerAction={handleTriggerAction}
          />
        </div>
      </main>
    </LazyMotion>
  );
}
