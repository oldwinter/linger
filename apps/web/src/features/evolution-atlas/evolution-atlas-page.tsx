import {
  ArrowLeft01Icon,
  Cancel01Icon,
  Orbit01Icon,
  Search01Icon,
  SidebarRightIcon,
} from "@hugeicons/core-free-icons";
import { domAnimation, LazyMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { readModuleActivity } from "@/features/desktop-update/release-unbox-model";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import {
  fetchAtlasVideosStatus,
  getAtlasVideosDaemonBridge,
  hasAtlasVideosDaemonBridge,
  type AtlasVideosBridgeConfig,
  type AtlasVideosStatusResponse,
} from "@/features/teamhub/atlas-videos-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { hasOpenModalDialog } from "@/lib/modal-presence";

import {
  AtlasReleaseTheaterModal,
  type AtlasStatusRefreshOptions,
} from "./atlas-release-theater-modal";
import {
  executeAtlasAction,
  executeAtlasSecondaryAction,
  resolveNodeAwakening,
  type NodeAwakeningStatus,
} from "./evolution-atlas-actions";
import {
  markEvolutionAtlasSeen,
  readExploredNodeState,
  readInspectorPinned,
  recordExploredNode,
  toggleExploredNode,
  writeInspectorPinned,
} from "./evolution-atlas-storage";
import {
  evolutionAtlasMessages as m,
  getNodeMessages,
  lineageTitleMessage,
} from "./evolution-atlas.messages";
import {
  EvolutionGenesisStrip,
  buildSpineTicksWithPublishedFilms,
  type MilestoneTick,
} from "./evolution-genesis-strip";
import {
  EVOLUTION_EPOCHS,
  EVOLUTION_LINEAGES,
  EVOLUTION_NODES,
  NODE_BY_ID,
  computeCausalClosure,
  matchesSpineTickVersion,
  matchesVersionMinorSeries,
  resolveCurrentVersionTag,
  resolveReleaseAnchorNode,
  type EvolutionEpochId,
  type EvolutionLineageId,
  type EvolutionNodeDefinition,
  type EvolutionNodeSecondaryAction,
} from "./evolution-manifest";
import { EvolutionSpecimenInspector } from "./evolution-specimen-drawer";
import {
  EvolutionStrataCanvas,
  type CanvasVariant,
} from "./evolution-strata-canvas";

const DEFAULT_SELECTED_NODE_ID = "standalone-gateway-theme-airgap-sync-v0166";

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

function pickVisibleElement<T extends HTMLElement>(
  desktopEl: T | undefined,
  mobileEl: T | undefined,
): T | undefined {
  if (desktopEl && desktopEl.offsetParent !== null) return desktopEl;
  if (mobileEl && mobileEl.offsetParent !== null) return mobileEl;
  return desktopEl ?? mobileEl;
}

type PendingScrollTarget =
  | { readonly kind: "epoch"; readonly epochId: EvolutionEpochId }
  | { readonly kind: "node"; readonly nodeId: string };

/**
 * LingerX Evolution Atlas (`/t/:tenantId/evolution`):
 * Native, lazy-loaded Orbital Strata map charting LingerX's evolution from
 * `simplexai-labs/linger @ edc9f5de` through the latest release and the dashed Horizon.
 * Opens with the desktop Specimen Inspector collapsed for an unobstructed
 * 6-column panoramic view, expanding smoothly on card click or pin toggle.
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
  const hasHorizonNodes = useMemo(
    () => EVOLUTION_NODES.some((node) => node.status === "horizon"),
    [],
  );
  const [recentOnly, setRecentOnly] = useState(false);
  const [showHorizon, setShowHorizon] = useState(true);
  const effectiveShowHorizon = showHorizon && hasHorizonNodes;
  const [inspectorPinned, setInspectorPinned] = useState(() =>
    readInspectorPinned(),
  );
  const [desktopInspectorOpen, setDesktopInspectorOpen] = useState(() =>
    readInspectorPinned(),
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(() =>
    readInspectorPinned() ? DEFAULT_SELECTED_NODE_ID : null,
  );
  const [focusedPulseNodeId, setFocusedPulseNodeId] = useState<string | null>(
    null,
  );
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [exploredState, setExploredState] = useState(() =>
    readExploredNodeState(),
  );
  const [moduleActivity] = useState(() => readModuleActivity());
  const [runningVersion, setRunningVersion] = useState<string | undefined>(() =>
    readDesktopVersion(),
  );
  const [videoBridge, setVideoBridge] =
    useState<AtlasVideosBridgeConfig | null>(null);
  const [videoBridgeReady, setVideoBridgeReady] = useState(
    () => !hasAtlasVideosDaemonBridge(),
  );
  const [videoStatus, setVideoStatus] =
    useState<AtlasVideosStatusResponse | null>(null);
  const [activeTheaterVersion, setActiveTheaterVersion] = useState<
    string | null
  >(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const strataScrollRef = useRef<HTMLDivElement>(null);
  const desktopEpochRefs = useRef<Map<EvolutionEpochId, HTMLElement>>(
    new Map(),
  );
  const mobileEpochRefs = useRef<Map<EvolutionEpochId, HTMLElement>>(new Map());
  const desktopNodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const mobileNodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingScrollRef = useRef<PendingScrollTarget | null>(null);
  const focusPulseTimerRef = useRef<number | null>(null);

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

  useEffect(
    () => () => {
      if (focusPulseTimerRef.current !== null) {
        window.clearTimeout(focusPulseTimerRef.current);
      }
    },
    [],
  );

  const currentVersionTag = useMemo(
    () => resolveCurrentVersionTag(runningVersion),
    [runningVersion],
  );

  // Acknowledge the current atlas edition once visited so the subtle coral
  // pulse dot in AccountMenu clears cleanly.
  useEffect(() => {
    markEvolutionAtlasSeen(runningVersion);
  }, [runningVersion]);

  const mountedRef = useRef(true);
  const videoBridgeRef = useRef<AtlasVideosBridgeConfig | null>(null);
  const statusSeqRef = useRef(0);
  const clearFloorSeqRef = useRef(0);
  const committedStatusSeqRef = useRef(0);
  const pendingCacheFillsRef = useRef<Set<number>>(new Set());
  const deferredStatusRef = useRef<{
    readonly seq: number;
    readonly status: AtlasVideosStatusResponse;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const pendingCacheFills = pendingCacheFillsRef.current;
    return () => {
      mountedRef.current = false;
      pendingCacheFills.clear();
      deferredStatusRef.current = null;
    };
  }, []);

  // Unified sequenced status reader shared by initial discovery, post-play
  // refresh, 404 recheck, and cache clear:
  // - `"cache_clear"` raises a permanent floor so pre-delete snapshots never
  //   resurrect deleted cache state.
  // - `"cache_fill"` defers older snapshots while the post-fill refresh is in
  //   flight, committing or superseding once settled so a transient 503/timeout
  //   never drops valid cached or legacy-daemon manifest information.
  // - `"read"` (initial mount, 404 recheck, playback cache hit) never drops
  //   still-valid earlier snapshots when a read fails or is cancelled.
  const runSequencedStatusFetch = useCallback(
    async (
      targetBridge: AtlasVideosBridgeConfig,
      options?: AtlasStatusRefreshOptions,
    ): Promise<AtlasVideosStatusResponse | null> => {
      const kind = options?.kind ?? "read";
      const seq = ++statusSeqRef.current;
      if (kind === "cache_clear") {
        clearFloorSeqRef.current = Math.max(clearFloorSeqRef.current, seq);
        // DELETE reports what remains on disk, even after a partial clear.
        // Keep that snapshot if the follow-up status read fails.
        const cleared = options?.clearedCache;
        if (
          mountedRef.current &&
          cleared &&
          Object.keys(cleared.versions).length > 0
        ) {
          const { cacheDirBytes, versions } = cleared;
          setVideoStatus((current) =>
            current ? { ...current, cacheDirBytes, versions } : current,
          );
        }
        if (deferredStatusRef.current && deferredStatusRef.current.seq < seq) {
          deferredStatusRef.current = null;
        }
      } else if (kind === "cache_fill") {
        pendingCacheFillsRef.current.add(seq);
      }

      const hasNewerPendingFill = (candidateSeq: number) => {
        for (const fillSeq of pendingCacheFillsRef.current) {
          if (fillSeq > candidateSeq) return true;
        }
        return false;
      };

      const commitSnapshot = (
        snapshotSeq: number,
        snapshot: AtlasVideosStatusResponse,
      ) => {
        committedStatusSeqRef.current = snapshotSeq;
        if (
          deferredStatusRef.current &&
          deferredStatusRef.current.seq <= snapshotSeq
        ) {
          deferredStatusRef.current = null;
        }
        setVideoStatus(snapshot);
      };

      let committed = false;
      try {
        const nextStatus = await fetchAtlasVideosStatus(
          targetBridge,
          options?.signal,
        );
        if (kind === "cache_fill") {
          pendingCacheFillsRef.current.delete(seq);
        }
        if (
          !mountedRef.current ||
          options?.signal?.aborted ||
          !nextStatus ||
          seq < clearFloorSeqRef.current ||
          seq <= committedStatusSeqRef.current
        ) {
          return nextStatus;
        }
        if (hasNewerPendingFill(seq)) {
          if (
            !deferredStatusRef.current ||
            seq > deferredStatusRef.current.seq
          ) {
            deferredStatusRef.current = { seq, status: nextStatus };
          }
          return nextStatus;
        }
        commitSnapshot(seq, nextStatus);
        committed = true;
        return nextStatus;
      } finally {
        if (kind === "cache_fill") {
          pendingCacheFillsRef.current.delete(seq);
          if (!committed && mountedRef.current) {
            const deferred = deferredStatusRef.current;
            if (
              deferred &&
              deferred.seq >= clearFloorSeqRef.current &&
              deferred.seq > committedStatusSeqRef.current &&
              !hasNewerPendingFill(deferred.seq)
            ) {
              deferredStatusRef.current = null;
              commitSnapshot(deferred.seq, deferred.status);
            }
          }
        }
      }
    },
    [],
  );

  const refreshAtlasVideoStatus = useCallback(
    async (
      options?: AtlasStatusRefreshOptions,
    ): Promise<AtlasVideosStatusResponse | null> => {
      const targetBridge = videoBridgeRef.current;
      if (!targetBridge) return null;
      return runSequencedStatusFetch(targetBridge, options);
    },
    [runSequencedStatusFetch],
  );

  // Zero-egress local cache discovery on mount: queries ONLY loopback daemon
  // status (0 B outbound internet); pure Web mode makes zero requests on open.
  // Mark the bridge ready as soon as loopback bridge discovery settles so a
  // slow or hung `/status` request never blocks cached offline media playback.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void getAtlasVideosDaemonBridge()
      .then(async (bridge) => {
        if (!active) return;
        if (!bridge) {
          setVideoBridgeReady(true);
          return;
        }
        videoBridgeRef.current = bridge;
        setVideoBridge(bridge);
        setVideoBridgeReady(true);
        await runSequencedStatusFetch(bridge, { signal: controller.signal });
      })
      .catch(() => {
        if (active) setVideoBridgeReady(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [runSequencedStatusFetch]);

  const registerEpochRef = useCallback(
    (
      epochId: EvolutionEpochId,
      variant: CanvasVariant,
      element: HTMLElement | null,
    ) => {
      const targetMap =
        variant === "desktop"
          ? desktopEpochRefs.current
          : mobileEpochRefs.current;
      if (element) targetMap.set(epochId, element);
      else targetMap.delete(epochId);
    },
    [],
  );

  const registerNodeRef = useCallback(
    (
      nodeId: string,
      variant: CanvasVariant,
      element: HTMLButtonElement | null,
    ) => {
      const targetMap =
        variant === "desktop"
          ? desktopNodeRefs.current
          : mobileNodeRefs.current;
      if (element) targetMap.set(nodeId, element);
      else targetMap.delete(nodeId);
    },
    [],
  );

  const scrollEpochIntoView = useCallback((epochId: EvolutionEpochId) => {
    const target = pickVisibleElement(
      desktopEpochRefs.current.get(epochId),
      mobileEpochRefs.current.get(epochId),
    );
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({
        behavior: navigationScrollBehavior(),
        block: "start",
      });
      return true;
    }
    return false;
  }, []);

  const triggerFocusPulse = useCallback((nodeId: string) => {
    setFocusedPulseNodeId(nodeId);
    if (typeof window === "undefined") return;
    if (focusPulseTimerRef.current !== null) {
      window.clearTimeout(focusPulseTimerRef.current);
    }
    focusPulseTimerRef.current = window.setTimeout(() => {
      setFocusedPulseNodeId((current) => (current === nodeId ? null : current));
      focusPulseTimerRef.current = null;
    }, 900);
  }, []);

  const scrollNodeIntoView = useCallback((nodeId: string) => {
    const target = pickVisibleElement(
      desktopNodeRefs.current.get(nodeId),
      mobileNodeRefs.current.get(nodeId),
    );
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({
        behavior: navigationScrollBehavior(),
        block: "center",
        inline: "nearest",
      });
      return true;
    }
    return false;
  }, []);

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

  const visibleEpochIds = useMemo(
    () => new Set(visibleNodes.map((node) => node.epochId)),
    [visibleNodes],
  );

  // Flush deferred scrolls after filter changes reveal the target DOM node.
  useEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending) return;
    const scrolled =
      pending.kind === "node"
        ? scrollNodeIntoView(pending.nodeId)
        : scrollEpochIntoView(pending.epochId);
    if (scrolled) {
      pendingScrollRef.current = null;
    }
  }, [scrollEpochIntoView, scrollNodeIntoView, visibleNodes]);

  const effectiveSelectedId = useMemo(() => {
    if (
      selectedNodeId &&
      visibleNodes.some((node) => node.id === selectedNodeId)
    ) {
      return selectedNodeId;
    }
    if (desktopInspectorOpen || mobileInspectorOpen) {
      return visibleNodes[0]?.id ?? null;
    }
    return null;
  }, [desktopInspectorOpen, mobileInspectorOpen, selectedNodeId, visibleNodes]);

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

  const resetHorizontalScroll = useCallback(() => {
    if (strataScrollRef.current) {
      strataScrollRef.current.scrollLeft = 0;
    }
  }, []);

  const handleResetFilters = useCallback(() => {
    setQuery("");
    setActiveLineage(null);
    setRecentOnly(false);
    setShowHorizon(true);
    resetHorizontalScroll();
  }, [resetHorizontalScroll]);

  const handleSelectAllLineages = useCallback(() => {
    setActiveLineage(null);
    resetHorizontalScroll();
  }, [resetHorizontalScroll]);

  const handleToggleLineage = useCallback(
    (lineageId: EvolutionLineageId) => {
      const next = activeLineage === lineageId ? null : lineageId;
      setActiveLineage(next);
      if (next === null) resetHorizontalScroll();
    },
    [activeLineage, resetHorizontalScroll],
  );

  const handleSelectNode = useCallback(
    (nodeId: string, openMobileSheet = false) => {
      setSelectedNodeId(nodeId);
      if (openMobileSheet) {
        setMobileInspectorOpen(true);
      } else {
        setDesktopInspectorOpen(true);
      }
    },
    [],
  );

  // Clicking an ancestor/descendant causal pill reveals the node if filtered,
  // synchronizes the top epoch highlight, and scrolls the card into view.
  const handleSelectFromInspector = useCallback(
    (nodeId: string) => {
      const target = NODE_BY_ID[nodeId];
      if (!target) return;
      const alreadyVisible = visibleNodes.some((node) => node.id === nodeId);
      if (!alreadyVisible) {
        if (target.status === "horizon") setShowHorizon(true);
        if (activeLineage && target.lineageId !== activeLineage) {
          setActiveLineage(null);
          resetHorizontalScroll();
        }
        if (recentOnly && !target.recentDelta && target.status !== "horizon") {
          setRecentOnly(false);
        }
        if (query.trim()) setQuery("");
      }
      setSelectedNodeId(nodeId);
      triggerFocusPulse(nodeId);
      if (alreadyVisible) {
        scrollNodeIntoView(nodeId);
      } else {
        pendingScrollRef.current = { kind: "node", nodeId };
      }
    },
    [
      activeLineage,
      query,
      recentOnly,
      resetHorizontalScroll,
      scrollNodeIntoView,
      triggerFocusPulse,
      visibleNodes,
    ],
  );

  const handleJumpEpoch = useCallback(
    (epochId: EvolutionEpochId) => {
      const hasEpochVisible = visibleNodes.some(
        (node) => node.epochId === epochId,
      );
      if (!hasEpochVisible) {
        if (epochId === "horizon") setShowHorizon(true);
        setActiveLineage(null);
        setRecentOnly(false);
        setQuery("");
        resetHorizontalScroll();
        const fallbackNode = EVOLUTION_NODES.find(
          (node) => node.epochId === epochId,
        );
        if (fallbackNode) setSelectedNodeId(fallbackNode.id);
        pendingScrollRef.current = { kind: "epoch", epochId };
        return;
      }
      scrollEpochIntoView(epochId);
      const firstInEpoch = visibleNodes.find(
        (node) => node.epochId === epochId,
      );
      if (firstInEpoch) setSelectedNodeId(firstInEpoch.id);
    },
    [resetHorizontalScroll, scrollEpochIntoView, visibleNodes],
  );

  const handleSelectSpineTick = useCallback(
    (tick: MilestoneTick) => {
      const findExactTickMatch = (pool: readonly EvolutionNodeDefinition[]) => {
        const direct = tick.focusNodeId
          ? pool.find((node) => node.id === tick.focusNodeId)
          : undefined;
        if (
          direct &&
          direct.version.trim().toLowerCase() ===
            tick.label.trim().toLowerCase()
        ) {
          return direct;
        }
        const byExactLabel = resolveReleaseAnchorNode(tick.label, pool, {
          exactOnly: true,
        });
        if (byExactLabel) return byExactLabel;
        if (direct) return direct;
        if (tick.versionMatch) {
          const byVersion = pool.find((node) =>
            matchesVersionMinorSeries(node.version, tick.versionMatch),
          );
          if (byVersion) return byVersion;
        }
        return undefined;
      };

      const findLatestInEpoch = (pool: readonly EvolutionNodeDefinition[]) => {
        for (let index = pool.length - 1; index >= 0; index -= 1) {
          if (pool[index]?.epochId === tick.epochId) {
            return pool[index];
          }
        }
        return undefined;
      };

      const visibleExactMatch = findExactTickMatch(visibleNodes);
      if (visibleExactMatch) {
        setSelectedNodeId(visibleExactMatch.id);
        triggerFocusPulse(visibleExactMatch.id);
        if (!scrollNodeIntoView(visibleExactMatch.id)) {
          scrollEpochIntoView(tick.epochId);
        }
        return;
      }

      const fullExactMatch = findExactTickMatch(EVOLUTION_NODES);
      if (fullExactMatch) {
        setActiveLineage(null);
        setRecentOnly(false);
        setQuery("");
        if (tick.epochId === "horizon") setShowHorizon(true);
        resetHorizontalScroll();
        setSelectedNodeId(fullExactMatch.id);
        triggerFocusPulse(fullExactMatch.id);
        pendingScrollRef.current = { kind: "node", nodeId: fullExactMatch.id };
        return;
      }

      const visibleEpochFallback = findLatestInEpoch(visibleNodes);
      if (visibleEpochFallback) {
        setSelectedNodeId(visibleEpochFallback.id);
        triggerFocusPulse(visibleEpochFallback.id);
        if (!scrollNodeIntoView(visibleEpochFallback.id)) {
          scrollEpochIntoView(tick.epochId);
        }
        return;
      }

      const fullEpochFallback = findLatestInEpoch(EVOLUTION_NODES);
      setActiveLineage(null);
      setRecentOnly(false);
      setQuery("");
      if (tick.epochId === "horizon") setShowHorizon(true);
      resetHorizontalScroll();
      if (fullEpochFallback) {
        setSelectedNodeId(fullEpochFallback.id);
        triggerFocusPulse(fullEpochFallback.id);
        pendingScrollRef.current = {
          kind: "node",
          nodeId: fullEpochFallback.id,
        };
      } else {
        pendingScrollRef.current = { kind: "epoch", epochId: tick.epochId };
      }
    },
    [
      resetHorizontalScroll,
      scrollEpochIntoView,
      scrollNodeIntoView,
      triggerFocusPulse,
      visibleNodes,
    ],
  );

  const handleOpenReleaseVideo = useCallback((version: string) => {
    setMobileInspectorOpen(false);
    setActiveTheaterVersion(version);
  }, []);

  const handleLocateVersionFromTheater = useCallback(
    (version: string) => {
      setActiveTheaterVersion(null);
      const releaseAnchor = resolveReleaseAnchorNode(version);
      if (releaseAnchor) {
        handleSelectFromInspector(releaseAnchor.id);
        setDesktopInspectorOpen(true);
        return;
      }
      const ticks = buildSpineTicksWithPublishedFilms(currentVersionTag);
      const matchedTick =
        ticks.find((tick) => matchesSpineTickVersion(version, tick)) ?? null;
      if (matchedTick) {
        handleSelectSpineTick(matchedTick);
        setDesktopInspectorOpen(true);
      }
    },
    [currentVersionTag, handleSelectFromInspector, handleSelectSpineTick],
  );

  const handleToggleDesktopInspector = useCallback(() => {
    if (desktopInspectorOpen) {
      setDesktopInspectorOpen(false);
      if (inspectorPinned) {
        setInspectorPinned(false);
        writeInspectorPinned(false);
      }
      return;
    }
    const nextSelected =
      selectedNodeId && visibleNodes.some((node) => node.id === selectedNodeId)
        ? selectedNodeId
        : (visibleNodes.find((node) => node.id === DEFAULT_SELECTED_NODE_ID)
            ?.id ??
          visibleNodes[0]?.id ??
          DEFAULT_SELECTED_NODE_ID);
    setSelectedNodeId(nextSelected);
    setDesktopInspectorOpen(true);
  }, [desktopInspectorOpen, inspectorPinned, selectedNodeId, visibleNodes]);

  const handleCloseDesktopInspector = useCallback(() => {
    setDesktopInspectorOpen(false);
    if (inspectorPinned) {
      setInspectorPinned(false);
      writeInspectorPinned(false);
    }
  }, [inspectorPinned]);

  const handleToggleInspectorPinned = useCallback(() => {
    const next = !inspectorPinned;
    setInspectorPinned(next);
    writeInspectorPinned(next);
    if (next) setDesktopInspectorOpen(true);
  }, [inspectorPinned]);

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

  const handleTriggerSecondaryAction = useCallback(
    (node: EvolutionNodeDefinition, action: EvolutionNodeSecondaryAction) => {
      setMobileInspectorOpen(false);
      executeAtlasSecondaryAction(node, action, {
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
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }

      // Yield all keyboard shortcuts (including Escape) to any foreground modal
      // such as the in-place Live Center drawer or Create Helper dialog.
      if (!mobileInspectorOpen && hasOpenModalDialog()) {
        return;
      }

      if (event.key === "Escape") {
        if (mobileInspectorOpen) {
          event.preventDefault();
          setMobileInspectorOpen(false);
          return;
        }
        if (isTypingTarget(event.target)) {
          if (query) {
            event.preventDefault();
            setQuery("");
          } else {
            (event.target as HTMLElement).blur();
          }
          return;
        }
        if (desktopInspectorOpen) {
          event.preventDefault();
          handleCloseDesktopInspector();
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

      if (event.key === "i" || event.key === "I" || event.key === "]") {
        event.preventDefault();
        handleToggleDesktopInspector();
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
          const initial = visibleNodes[0]!;
          setSelectedNodeId(initial.id);
          scrollNodeIntoView(initial.id);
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
            scrollNodeIntoView(nextInEpoch.id);
            return;
          }
          const linear = visibleNodes[currentIndex + delta];
          if (linear) {
            setSelectedNodeId(linear.id);
            scrollNodeIntoView(linear.id);
          }
          return;
        }

        const dir = event.key === "ArrowDown" ? 1 : -1;
        const sameLineage = visibleNodes.filter(
          (node) => node.lineageId === current.lineageId,
        );
        const posInLineage = sameLineage.findIndex(
          (node) => node.id === current.id,
        );
        const nextInLineage = sameLineage[posInLineage + dir];
        if (nextInLineage) {
          setSelectedNodeId(nextInLineage.id);
          scrollNodeIntoView(nextInLineage.id);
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
          const nextNode = candidateEpochNodes[0]!;
          setSelectedNodeId(nextNode.id);
          scrollNodeIntoView(nextNode.id);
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
    desktopInspectorOpen,
    effectiveSelectedId,
    handleCloseDesktopInspector,
    handleResetFilters,
    handleToggleDesktopInspector,
    handleToggleLineage,
    handleTriggerAction,
    hasActiveFilters,
    mobileInspectorOpen,
    query,
    scrollNodeIntoView,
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

          {/* Search + Delta / Horizon Filter Controls + Desktop Inspector Toggle */}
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
                  aria-label={t(m.clearSearch)}
                  className="absolute right-2 inline-flex size-4 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  data-testid="evolution-clear-search"
                  onClick={() => setQuery("")}
                  title={t(m.clearSearch)}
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

            {hasHorizonNodes ? (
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
            ) : null}

            {hasActiveFilters && visibleNodes.length > 0 ? (
              <Button
                data-testid="evolution-reset-filters"
                data-voice-readonly=""
                onClick={handleResetFilters}
                size="compact"
                tone="ghost"
              >
                {t(m.clearFilters)}
              </Button>
            ) : null}

            <button
              aria-label={
                desktopInspectorOpen
                  ? t(m.inspectorHideLabel)
                  : t(m.inspectorShowLabel)
              }
              aria-pressed={desktopInspectorOpen}
              className={cn(
                "hidden h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none lg:inline-flex",
                desktopInspectorOpen
                  ? "border-app-border-strong bg-muted text-foreground"
                  : "border-border bg-card text-muted-foreground hover:border-app-border-strong hover:text-foreground",
              )}
              data-testid="evolution-inspector-toggle"
              data-voice-close={desktopInspectorOpen ? "" : undefined}
              onClick={handleToggleDesktopInspector}
              title={
                desktopInspectorOpen
                  ? t(m.inspectorHideLabel)
                  : t(m.inspectorShowLabel)
              }
              type="button"
            >
              <Icon icon={SidebarRightIcon} size={14} />
              <span>{t(m.inspectorToggle)}</span>
            </button>
          </div>
        </header>

        {/* Main Split Workspace: Left Scrollable Strata Canvas + Collapsible Right Specimen Inspector */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="workspace-scrollbar min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto px-4 pb-6 md:px-6">
            <div className="pt-4">
              <EvolutionGenesisStrip
                activeEpochId={selectedNode?.epochId}
                activeNodeVersion={selectedNode?.version}
                awakenedCount={awakenedCount}
                currentVersionTag={currentVersionTag}
                onJumpEpoch={handleJumpEpoch}
                onOpenReleaseVideo={handleOpenReleaseVideo}
                onSelectSpineTick={handleSelectSpineTick}
                releaseCacheByVersion={videoStatus?.versions}
                showHorizon={effectiveShowHorizon}
                totalLandedCount={totalLandedCount}
                visibleEpochIds={visibleEpochIds}
              />
            </div>

            {/* Mobile-only wrapping lineage chip filter bar (desktop uses integrated sticky column headers) */}
            <div
              className="flex flex-wrap items-center gap-1.5 lg:hidden"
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
                onClick={handleSelectAllLineages}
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
                  </button>
                );
              })}
            </div>

            {visibleNodes.length > 0 ? (
              <EvolutionStrataCanvas
                activeLineage={activeLineage}
                awakeningById={awakeningById}
                causalClosure={causalClosure}
                focusedPulseNodeId={focusedPulseNodeId}
                onSelectAllLineages={handleSelectAllLineages}
                onSelectNode={handleSelectNode}
                onToggleLineage={handleToggleLineage}
                registerEpochRef={registerEpochRef}
                registerNodeRef={registerNodeRef}
                scrollContainerRef={strataScrollRef}
                selectedNodeId={effectiveSelectedId}
                showHorizon={effectiveShowHorizon}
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
                  data-testid="evolution-empty-reset"
                  data-voice-readonly=""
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
            desktopOpen={desktopInspectorOpen}
            isLabEnabled={labs.isRawEnabled}
            isSimpleMode={labs.isSimpleMode}
            mobileOpen={mobileInspectorOpen}
            node={selectedNode}
            onCloseDesktop={handleCloseDesktopInspector}
            onCloseMobile={() => setMobileInspectorOpen(false)}
            onOpenReleaseVideo={handleOpenReleaseVideo}
            onSelectNode={handleSelectFromInspector}
            onToggleExplored={handleToggleExplored}
            onTogglePinned={handleToggleInspectorPinned}
            onTriggerAction={handleTriggerAction}
            onTriggerSecondaryAction={handleTriggerSecondaryAction}
            pinned={inspectorPinned}
            releaseCacheByVersion={videoStatus?.versions}
          />
        </div>

        {activeTheaterVersion ? (
          <AtlasReleaseTheaterModal
            bridge={videoBridge}
            bridgeReady={videoBridgeReady}
            onClose={() => setActiveTheaterVersion(null)}
            onFetchStatus={refreshAtlasVideoStatus}
            onLocateVersion={handleLocateVersionFromTheater}
            onRefreshStatus={refreshAtlasVideoStatus}
            onSelectVersion={setActiveTheaterVersion}
            status={videoStatus}
            version={activeTheaterVersion}
          />
        ) : null}
      </main>
    </LazyMotion>
  );
}
