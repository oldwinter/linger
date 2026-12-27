import {
  Activity01Icon,
  Bug01Icon,
  Cancel01Icon,
  CommandLineIcon,
  Copy01Icon,
  Download04Icon,
  FolderOpenIcon,
  RefreshIcon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { useAirgap } from "@/features/airgap/airgap-context";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import { runtimeStoppedEvent } from "@/features/rooms/runtime-status/runtime-presentation-events";
import { roomRuntimePresentationEventsQueryOptions } from "@/features/rooms/runtime-status/runtime-presentation-events-query";
import { SaveDiagnosticsButton } from "@/features/settings/save-diagnostics-button";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";
import { getOpenModalDialogs } from "@/lib/modal-presence";
import {
  roomDiagnosticsEnabled,
  setRoomDiagnosticsEnabled,
} from "@/lib/room-diagnostics";

import {
  useDeveloperMode,
  type DeveloperDebugTab,
  type DeveloperTraceTarget,
} from "../developer-mode-context";
import { developerModeMessages as m } from "../developer-mode.messages";
import {
  buildExportableDebugSnapshot,
  buildRunTraceView,
} from "../trace/trace-builder";
import { TraceInspectorView } from "../trace/trace-inspector-view";

interface DesktopAboutInfoSnapshot {
  readonly shellVersion?: string;
  readonly appVersion?: string;
  readonly electronVersion?: string;
  readonly chromeVersion?: string;
  readonly nodeVersion?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly serverUrl?: string;
  readonly serverMode?: "local" | "remote";
  readonly daemonRuntime?: string;
  readonly daemonBridge?: string;
  readonly activeOperations?: number;
  readonly canRestartApp?: boolean;
}

interface DesktopAboutApiLike {
  getInfo?(): Promise<DesktopAboutInfoSnapshot>;
  revealPath?(target: "logs"): Promise<void>;
  restartApp?(): Promise<boolean | void>;
}

function getDesktopAboutApi(): DesktopAboutApiLike | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { lingerDesktop?: { about?: DesktopAboutApiLike } })
    .lingerDesktop?.about;
}

interface NetworkEventLike {
  readonly id: string;
  readonly at: number;
  readonly target: string;
  readonly boundary: string;
  readonly source: string;
  readonly kind: string;
  readonly state: string;
  readonly reason?: string;
}

const MAX_ROOM_RUNS_LISTED = 25;

const DRAWER_FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getDrawerFocusables(root: HTMLElement): HTMLElement[] {
  const candidates = root.querySelectorAll<HTMLElement>(
    DRAWER_FOCUSABLE_SELECTOR,
  );
  const result: HTMLElement[] = [];
  for (const element of candidates) {
    if (
      element.tabIndex < 0 ||
      element.hasAttribute("disabled") ||
      element.getAttribute("aria-disabled") === "true" ||
      element.closest('[inert], [hidden], [aria-hidden="true"]')
    ) {
      continue;
    }
    result.push(element);
  }
  return result;
}

export function DebugPanelDrawer() {
  const t = useT();
  const titleId = useId();
  const drawerRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const { tenantId = "", roomId: activeRoomId } = useParams();
  const { client } = useTeamHubRuntime();
  const airgap = useAirgap();
  const {
    state,
    debugPanelOpen,
    activeTab,
    selectedTrace,
    recentTraces,
    closeDebugPanel,
    setActiveTab,
    selectTraceTarget,
    openTraceTarget,
    openDevTools,
  } = useDeveloperMode();

  const [traceSearch, setTraceSearch] = useState("");
  const [traceStatusFilter, setTraceStatusFilter] = useState<
    "all" | "running" | "failed"
  >("all");
  const [roomDiagOn, setRoomDiagOn] = useState(() => roomDiagnosticsEnabled());
  const [copiedClientId, setCopiedClientId] = useState(false);

  const isDrawerVisible = state.enabled && debugPanelOpen;

  // Focus management: capture opener before entering drawer, move focus into
  // drawer, and safely restore focus via queueMicrotask on close/unmount.
  useEffect(() => {
    if (!isDrawerVisible) return;
    const drawer = drawerRef.current;
    const active = document.activeElement;
    // Strict Mode may replay this effect while focus is already in the drawer.
    if (!drawer?.contains(active)) {
      openerRef.current =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement
          ? active
          : null;
    }
    if (closeButtonRef.current) {
      closeButtonRef.current.focus();
    } else if (drawer) {
      const first = getDrawerFocusables(drawer)[0];
      (first ?? drawer).focus();
    }
    return () => {
      const opener = openerRef.current;
      if (!opener) return;
      queueMicrotask(() => {
        if (drawer?.isConnected) return;
        if (openerRef.current === opener) openerRef.current = null;
        const currentActive = document.activeElement;
        if (
          currentActive !== null &&
          currentActive !== document.body &&
          currentActive !== document.documentElement
        ) {
          return;
        }
        if (opener.isConnected && !opener.closest("[inert]")) {
          opener.focus();
        }
      });
    };
  }, [isDrawerVisible]);

  // Trap Tab/Shift+Tab inside the modal drawer (including root-container
  // Shift+Tab wrap) and close on unhandled, non-IME Escape.
  useEffect(() => {
    if (!isDrawerVisible) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        (event.key !== "Escape" && event.key !== "Tab")
      )
        return;
      const drawer = drawerRef.current;
      if (!drawer) return;
      const active = document.activeElement;
      // Native dialogs handle Escape through cancel after keydown has bubbled.
      if (
        getOpenModalDialogs().some(
          (modal) => !modal.contains(drawer) && modal.contains(active),
        )
      )
        return;
      if (event.key === "Escape") {
        if (isImeComposition(event)) return;
        event.preventDefault();
        closeDebugPanel();
        return;
      }
      const focusables = getDrawerFocusables(drawer);
      if (focusables.length === 0) {
        event.preventDefault();
        drawer.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (event.shiftKey) {
        if (active === first || active === drawer || !drawer.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !drawer.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeDebugPanel, isDrawerVisible]);

  const aboutApi = getDesktopAboutApi();
  const aboutQuery = useQuery({
    enabled: isDrawerVisible && typeof aboutApi?.getInfo === "function",
    queryKey: ["developer-mode", "desktop-about-info"],
    queryFn: () => aboutApi!.getInfo!(),
    retry: false,
    staleTime: 10_000,
  });

  // Load recent runs for the currently viewed Room via the real listRoomRunStatuses API,
  // forwarding AbortSignal so drawer close/unmount cancels in-flight requests (P1-5, P1-6).
  const roomRunsQuery = useQuery({
    queryKey: [
      "developer-mode",
      tenantId,
      "room-run-statuses",
      activeRoomId ?? "",
    ],
    queryFn: ({ signal }) =>
      client.listRoomRunStatuses(activeRoomId!, { signal }),
    enabled:
      isDrawerVisible &&
      Boolean(tenantId) &&
      Boolean(activeRoomId) &&
      typeof client.listRoomRunStatuses === "function",
    retry: false,
    staleTime: 5_000,
  });

  const roomRuns = useMemo(() => {
    const items = Array.isArray(roomRunsQuery.data?.items)
      ? roomRunsQuery.data.items
      : [];
    return items.slice(0, MAX_ROOM_RUNS_LISTED);
  }, [roomRunsQuery.data?.items]);

  const traceEntries = useMemo(() => {
    const byId = new Map<
      string,
      DeveloperTraceTarget & { readonly status?: string }
    >();
    for (const item of recentTraces) {
      byId.set(item.id, item);
    }
    for (const run of roomRuns) {
      const id = run.run_id || run.id;
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          roomId: run.room_id,
          runId: run.run_id,
          agentName: run.agent?.display_name || "Agent",
          title: run.visibility_title,
          createdAt: run.created_at,
          status: run.status,
        });
      }
    }
    const list = [...byId.values()];
    const term = traceSearch.trim().toLowerCase();
    return list.filter((entry) => {
      if (traceStatusFilter === "running" && entry.status !== "active") {
        return false;
      }
      if (traceStatusFilter === "failed" && entry.status !== "aborted") {
        return false;
      }
      if (!term) return true;
      return (
        entry.agentName.toLowerCase().includes(term) ||
        (entry.title?.toLowerCase().includes(term) ?? false) ||
        entry.id.toLowerCase().includes(term) ||
        entry.roomId.toLowerCase().includes(term)
      );
    });
  }, [recentTraces, roomRuns, traceSearch, traceStatusFilter]);

  const effectiveTarget = selectedTrace ?? traceEntries[0] ?? null;

  // Stable query key based on actual request parameters (P1-7: avoids duplicate fetch
  // when runId resolves from activityLog.run_id or linked runs) and passes AbortSignal.
  const activityRequestScope = effectiveTarget?.messageId
    ? `msg:${effectiveTarget.messageId}`
    : effectiveTarget?.runId
      ? `run:${effectiveTarget.runId}`
      : "";

  const activityLogQuery = useQuery({
    enabled:
      isDrawerVisible &&
      activeTab === "traces" &&
      Boolean(effectiveTarget?.roomId) &&
      Boolean(activityRequestScope) &&
      typeof client.api?.GET === "function",
    queryKey: [
      "developer-mode",
      tenantId,
      "trace-activities",
      effectiveTarget?.roomId ?? "",
      activityRequestScope,
    ],
    queryFn: ({ signal }) => {
      if (effectiveTarget?.messageId) {
        return teamHubData(
          client.api.GET("/v0/rooms/{roomId}/messages/{messageId}/activities", {
            params: {
              path: {
                roomId: effectiveTarget.roomId,
                messageId: effectiveTarget.messageId,
              },
              query: { include_instructions: true },
            },
            signal,
          }),
        );
      }
      return teamHubData(
        client.api.GET("/v0/rooms/{roomId}/runs/{runId}/activities", {
          params: {
            path: {
              roomId: effectiveTarget!.roomId,
              runId: effectiveTarget!.runId!,
            },
            query: { include_instructions: true },
          },
          signal,
        }),
      );
    },
    retry: false,
    staleTime: 15_000,
  });

  // P1-4: For message targets, ONLY server-authoritative activityLog.run_id is
  // confirmed immediately. Never let an unverified caller runId override
  // activityLog.run_id or bind an active room run while activityLog is pending.
  const serverLinkedRunId = effectiveTarget?.messageId
    ? activityLogQuery.data?.run_id
    : effectiveTarget?.runId;

  // Fallback message -> run lookup ONLY when older server omits activityLog.run_id.
  // Passes AbortSignal so unmount/close cancels in-flight lookup (P1-6).
  const linkedMessageRunsQuery = useQuery({
    enabled:
      isDrawerVisible &&
      activeTab === "traces" &&
      Boolean(effectiveTarget?.roomId) &&
      Boolean(effectiveTarget?.messageId) &&
      !serverLinkedRunId &&
      !activityLogQuery.isPending &&
      typeof client.listRoomRuntimePresentationRuns === "function",
    queryKey: [
      "developer-mode",
      tenantId,
      "message-linked-runs",
      effectiveTarget?.roomId ?? "",
      effectiveTarget?.messageId ?? "",
    ],
    queryFn: ({ signal }) =>
      client.listRoomRuntimePresentationRuns(
        effectiveTarget!.roomId,
        [effectiveTarget!.messageId!],
        undefined,
        { signal },
      ),
    retry: false,
    staleTime: 10_000,
  });

  const fallbackCandidateRun = useMemo(() => {
    if (
      serverLinkedRunId ||
      !effectiveTarget?.messageId ||
      activityLogQuery.isPending
    ) {
      return undefined;
    }
    const items = linkedMessageRunsQuery.data?.items;
    if (Array.isArray(items) && items.length > 0) {
      const nonActive = items.filter((item) => item.status !== "active");
      if (nonActive.length === 1) return nonActive[0];
      if (items.length === 1) return items[0];
    }
    return undefined;
  }, [
    activityLogQuery.isPending,
    effectiveTarget?.messageId,
    linkedMessageRunsQuery.data?.items,
    serverLinkedRunId,
  ]);

  // Only probe a fallback runId (or caller hint on a message target after
  // activityLog resolved without run_id) to verify output_id === messageId.
  const probeRunId =
    serverLinkedRunId ??
    fallbackCandidateRun?.run_id ??
    (!activityLogQuery.isPending && effectiveTarget?.messageId
      ? effectiveTarget.runId
      : undefined);

  const presentationEventsQuery = useQuery({
    ...roomRuntimePresentationEventsQueryOptions(
      client,
      tenantId,
      effectiveTarget?.roomId ?? "",
      probeRunId ?? "",
    ),
    enabled:
      isDrawerVisible &&
      activeTab === "traces" &&
      Boolean(effectiveTarget?.roomId) &&
      Boolean(probeRunId) &&
      typeof client.api?.GET === "function",
    retry: false,
    refetchInterval: false,
    refetchIntervalInBackground: false,
  });

  // When resolved via fallback (without server activityLog.run_id), require strict
  // output_id === messageId confirmation before treating the run as linked (P1-4).
  const fallbackEventsVerified = useMemo(() => {
    if (serverLinkedRunId || !effectiveTarget?.messageId) return true;
    const items = presentationEventsQuery.data?.items;
    if (!items || items.length === 0) return false;
    return items.some(
      (rec) =>
        rec.event.type === "presentation.output_created" &&
        rec.event.output_id === effectiveTarget.messageId,
    );
  }, [
    effectiveTarget?.messageId,
    presentationEventsQuery.data?.items,
    serverLinkedRunId,
  ]);

  const confirmedRunId =
    serverLinkedRunId ?? (fallbackEventsVerified ? probeRunId : undefined);
  const safePresentationEvents =
    Boolean(confirmedRunId) &&
    (Boolean(serverLinkedRunId) || fallbackEventsVerified)
      ? presentationEventsQuery.data?.items
      : undefined;

  // P1-6: Track exact (targetRoomId, confirmedRunId) status independently of the
  // active room's top-25 roomRuns list, forwarding AbortSignal.
  const targetRunStatusQuery = useQuery({
    enabled:
      isDrawerVisible &&
      activeTab === "traces" &&
      Boolean(effectiveTarget?.roomId) &&
      Boolean(confirmedRunId) &&
      typeof client.listRoomRuntimePresentationRuns === "function",
    queryKey: [
      "developer-mode",
      tenantId,
      "target-run-status",
      effectiveTarget?.roomId ?? "",
      confirmedRunId ?? "",
    ],
    queryFn: ({ signal }) =>
      client.listRoomRuntimePresentationRuns(
        effectiveTarget!.roomId,
        [],
        confirmedRunId,
        { signal },
      ),
    retry: false,
    staleTime: 5_000,
  });

  const matchedRun = useMemo(() => {
    if (!confirmedRunId) return undefined;
    const targetItems = Array.isArray(targetRunStatusQuery.data?.items)
      ? targetRunStatusQuery.data.items
      : [];
    return (
      targetItems.find((r) => r.run_id === confirmedRunId) ??
      roomRuns.find(
        (r) =>
          r.run_id === confirmedRunId && r.room_id === effectiveTarget?.roomId,
      ) ??
      (fallbackCandidateRun?.run_id === confirmedRunId
        ? fallbackCandidateRun
        : undefined)
    );
  }, [
    confirmedRunId,
    effectiveTarget?.roomId,
    fallbackCandidateRun,
    roomRuns,
    targetRunStatusQuery.data?.items,
  ]);

  const stoppedEvent = useMemo(
    () =>
      safePresentationEvents
        ? runtimeStoppedEvent(safePresentationEvents)
        : undefined,
    [safePresentationEvents],
  );
  const isTargetTerminal =
    Boolean(stoppedEvent) ||
    matchedRun?.status === "completed" ||
    matchedRun?.status === "aborted";
  const hasContinuingOutput = useMemo(
    () =>
      Boolean(
        safePresentationEvents?.some(
          (rec) =>
            rec.event.type === "presentation.output_created" &&
            rec.event.continues === true,
        ),
      ),
    [safePresentationEvents],
  );
  const isTargetPollingActive =
    isDrawerVisible &&
    activeTab === "traces" &&
    Boolean(effectiveTarget?.roomId) &&
    Boolean(confirmedRunId) &&
    !isTargetTerminal &&
    (matchedRun?.status === "active" || hasContinuingOutput);

  const refetchActivityLog = activityLogQuery.refetch;
  const refetchPresentationEvents = presentationEventsQuery.refetch;
  const refetchTargetRunStatus = targetRunStatusQuery.refetch;
  const hadActiveTargetKeyRef = useRef<string | null>(null);
  const terminalRefetchedKeyRef = useRef<string | null>(null);
  const pendingFinalActivityRefetchKeyRef = useRef<string | null>(null);
  const targetPollingKey =
    effectiveTarget?.roomId && confirmedRunId
      ? `${effectiveTarget.roomId}:${confirmedRunId}`
      : null;
  const finalActivityScopeKey =
    effectiveTarget?.roomId && confirmedRunId
      ? `${effectiveTarget.roomId}:${effectiveTarget.messageId ?? ""}:${confirmedRunId}`
      : null;
  const activityLogFetchStatus = activityLogQuery.fetchStatus;

  // Clear pending terminal refetch marker and active polling history when
  // drawer closes, Developer Mode turns off, or the selected trace target changes (P1-1).
  useEffect(() => {
    if (!isDrawerVisible) {
      pendingFinalActivityRefetchKeyRef.current = null;
      hadActiveTargetKeyRef.current = null;
      return;
    }
    if (activeTab !== "traces") {
      pendingFinalActivityRefetchKeyRef.current = null;
      return;
    }
    if (
      pendingFinalActivityRefetchKeyRef.current &&
      pendingFinalActivityRefetchKeyRef.current !== finalActivityScopeKey
    ) {
      pendingFinalActivityRefetchKeyRef.current = null;
    }
  }, [activeTab, finalActivityScopeKey, isDrawerVisible]);

  // P1-4 & P1-6: Serial polling loop with cancelRefetch: false so slow (>1.5s)
  // in-flight refreshes are NEVER canceled by the next tick. Waits for the
  // active poll cycle to settle before scheduling the next 1.5s delay, and
  // stops cleanly on unmount, target change, or terminal state.
  useEffect(() => {
    if (!isTargetPollingActive || !targetPollingKey) return;
    hadActiveTargetKeyRef.current = targetPollingKey;
    let disposed = false;
    let timerId: number | undefined;

    const scheduleNext = () => {
      if (disposed) return;
      timerId = window.setTimeout(() => {
        if (disposed) return;
        void Promise.allSettled([
          refetchPresentationEvents({ cancelRefetch: false }),
          refetchActivityLog({ cancelRefetch: false }),
          refetchTargetRunStatus({ cancelRefetch: false }),
        ]).then(() => {
          scheduleNext();
        });
      }, 1_500);
    };

    scheduleNext();
    return () => {
      disposed = true;
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
    };
  }, [
    isTargetPollingActive,
    refetchActivityLog,
    refetchPresentationEvents,
    refetchTargetRunStatus,
    targetPollingKey,
  ]);

  // P1-1: When a previously active target transitions to terminal, queue a
  // post-terminal activity refetch and ONLY dispatch it once activityLogQuery
  // is completely idle so TanStack Query never coalesces it onto an older
  // pre-terminal in-flight fetch.
  useEffect(() => {
    if (
      !isDrawerVisible ||
      activeTab !== "traces" ||
      !targetPollingKey ||
      !finalActivityScopeKey ||
      !isTargetTerminal
    ) {
      return;
    }
    if (
      hadActiveTargetKeyRef.current === targetPollingKey &&
      terminalRefetchedKeyRef.current !== finalActivityScopeKey &&
      pendingFinalActivityRefetchKeyRef.current !== finalActivityScopeKey
    ) {
      pendingFinalActivityRefetchKeyRef.current = finalActivityScopeKey;
    }
    if (
      pendingFinalActivityRefetchKeyRef.current === finalActivityScopeKey &&
      activityLogFetchStatus === "idle"
    ) {
      pendingFinalActivityRefetchKeyRef.current = null;
      terminalRefetchedKeyRef.current = finalActivityScopeKey;
      void refetchActivityLog({ cancelRefetch: false });
    }
  }, [
    activeTab,
    activityLogFetchStatus,
    finalActivityScopeKey,
    isDrawerVisible,
    isTargetTerminal,
    refetchActivityLog,
    targetPollingKey,
  ]);

  const unlinkedRunNotice = Boolean(
    effectiveTarget?.messageId &&
    !serverLinkedRunId &&
    !activityLogQuery.isPending &&
    !linkedMessageRunsQuery.isPending &&
    (!probeRunId ||
      (!presentationEventsQuery.isPending && !fallbackEventsVerified)),
  );

  const builtTrace = useMemo(() => {
    if (!effectiveTarget) return null;
    return buildRunTraceView({
      traceId:
        confirmedRunId ?? effectiveTarget.messageId ?? effectiveTarget.id,
      roomId: effectiveTarget.roomId,
      messageId: effectiveTarget.messageId,
      agentName: effectiveTarget.agentName,
      runCreatedAt: confirmedRunId
        ? (matchedRun?.created_at ?? effectiveTarget.createdAt)
        : effectiveTarget.createdAt,
      runUpdatedAt: confirmedRunId
        ? (matchedRun?.finished_at ?? matchedRun?.updated_at)
        : undefined,
      runStatus: confirmedRunId ? matchedRun?.status : undefined,
      presentationEvents: safePresentationEvents,
      activityLog: activityLogQuery.data,
      activityLoadError: activityLogQuery.isError,
      eventsLoadError:
        Boolean(confirmedRunId) && presentationEventsQuery.isError,
      clientId: state.clientId,
    });
  }, [
    activityLogQuery.data,
    activityLogQuery.isError,
    confirmedRunId,
    effectiveTarget,
    matchedRun?.created_at,
    matchedRun?.finished_at,
    matchedRun?.status,
    matchedRun?.updated_at,
    presentationEventsQuery.isError,
    safePresentationEvents,
    state.clientId,
  ]);

  const networkActivityQuery = useQuery({
    enabled:
      isDrawerVisible &&
      activeTab === "events" &&
      typeof client.api?.GET === "function",
    queryKey: ["developer-mode", "local-network-activity"],
    queryFn: async ({ signal }) => {
      const serverData = await teamHubData(
        client.api.GET("/v0/local/network-activity", { signal }),
      ).catch(() => null);
      const events: NetworkEventLike[] = [];
      if (Array.isArray(serverData?.events)) {
        for (const item of serverData.events) {
          events.push(item);
        }
      }
      return events.slice(-40).reverse();
    },
    retry: false,
    staleTime: 5_000,
  });

  if (!isDrawerVisible) return null;

  const failedRuns = roomRuns.filter(
    (run) => run.status === "aborted" || Boolean(run.failure),
  );

  const tabs: readonly SegmentedTab<DeveloperDebugTab>[] = [
    { id: "traces", label: t(m.tabTraces) },
    { id: "runtime", label: t(m.tabRuntime) },
    { id: "events", label: t(m.tabEvents) },
  ];

  async function handleOpenDevTools() {
    const result = await openDevTools();
    if (!result.ok) {
      showToast({
        message:
          result.reason === "unsupported"
            ? t(m.openDevToolsWebOnly)
            : t(m.openDevToolsFailed),
        tone: "danger",
      });
    }
  }

  function handleExportDiagnosticSnapshot() {
    const snapshot = buildExportableDebugSnapshot({
      includeIdentifiers: false,
      clientId: state.clientId,
      developerMode: {
        enabled: state.enabled,
        isDesktop: state.isDesktop,
        cdpEnabled: state.cdpEnabled,
        cdpPort: state.cdpPort,
        cdpRuntime: state.cdpRuntime,
      },
      airgapEnabled: airgap.enabled,
      about: aboutQuery.data ?? null,
      recentTraceCount: traceEntries.length,
      failedRuns,
    });
    const blob = new Blob([`${JSON.stringify(snapshot, null, 2)}\n`], {
      type: "application/json",
    });
    triggerArtifactDownload(blob, "lingerx-developer-diagnostics.json");
    showToast({ message: t(m.snapshotExported), tone: "neutral" });
  }

  async function handleCopyClientId() {
    if (!state.clientId) return;
    try {
      await writeClipboardText(state.clientId);
    } catch {
      return;
    }
    setCopiedClientId(true);
    showToast({ message: t(m.clientIdCopied), tone: "neutral" });
    window.setTimeout(() => setCopiedClientId(false), 1_600);
  }

  const cdpStatusSummary = !state.isDesktop
    ? t(m.runtimeWebHost)
    : !state.cdpRuntime.active
      ? t(m.runtimeCdpDisabled)
      : state.cdpRuntime.bindState === "port_in_use"
        ? t(m.cdpStatusPortInUse, {
            port: String(state.cdpRuntime.port ?? state.cdpPort),
          })
        : state.cdpRuntime.bindState === "not_listening" &&
            state.cdpRuntime.address
          ? t(m.cdpStatusNotListening, { address: state.cdpRuntime.address })
          : state.cdpRuntime.bindState === "probe_failed" &&
              state.cdpRuntime.address
            ? t(m.cdpStatusProbeFailed, { address: state.cdpRuntime.address })
            : state.cdpRuntime.bindState === "pending" &&
                state.cdpRuntime.address
              ? t(m.cdpStatusPending, { address: state.cdpRuntime.address })
              : state.cdpRuntime.source === "cli" && state.cdpRuntime.address
                ? t(m.cdpStatusCliOverride, {
                    address: state.cdpRuntime.address,
                  })
                : state.cdpRuntime.address
                  ? t(m.cdpStatusListening, {
                      address: state.cdpRuntime.address,
                    })
                  : t(m.runtimeCdpDisabled);

  const traceBothFailed =
    activityLogQuery.isError &&
    (!confirmedRunId || presentationEventsQuery.isError);
  const traceStillLoading =
    activityLogQuery.isPending &&
    (!confirmedRunId || presentationEventsQuery.isPending);

  return (
    <div
      aria-labelledby={titleId}
      aria-modal="true"
      className="fixed inset-0 z-50 flex justify-end"
      data-testid="developer-debug-panel"
      ref={drawerRef}
      role="dialog"
      tabIndex={-1}
    >
      <button
        aria-label={t(m.closeDrawer)}
        className="fixed inset-0 cursor-default bg-(--app-overlay)"
        data-voice-close=""
        onClick={closeDebugPanel}
        style={{
          WebkitBackdropFilter: "blur(2px)",
          backdropFilter: "blur(2px)",
        }}
        tabIndex={-1}
        type="button"
      />
      <div className="relative z-10 flex h-full w-full max-w-5xl flex-col border-l border-border bg-background shadow-2xl">
        {/* Drawer Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
              <Icon icon={Bug01Icon} size={16} />
            </span>
            <div className="min-w-0">
              <h2
                className="truncate text-sm font-semibold text-foreground"
                id={titleId}
              >
                {t(m.drawerTitle)}
              </h2>
              <p className="truncate text-xs text-muted-foreground">
                {t(m.drawerSubtitle)}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedTabs
              items={tabs}
              label={t(m.drawerTitle)}
              onChange={setActiveTab}
              value={activeTab}
            />
            <Button
              data-testid="developer-debug-export-snapshot"
              onClick={handleExportDiagnosticSnapshot}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Download04Icon} size={13} />
              {t(m.exportSnapshot)}
            </Button>
            {state.isDesktop ? (
              <SaveDiagnosticsButton tone="secondary" />
            ) : null}
            <button
              ref={closeButtonRef}
              aria-label={t(m.closeDrawer)}
              className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close=""
              onClick={closeDebugPanel}
              title={t(m.closeDrawer)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={16} />
            </button>
          </div>
        </header>

        {/* Body (allows vertical scroll on narrow viewports, split scroll on desktop) */}
        <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto p-4 lg:overflow-hidden">
          {activeTab === "traces" ? (
            traceEntries.length === 0 &&
            !effectiveTarget &&
            !traceSearch.trim() &&
            traceStatusFilter === "all" &&
            !roomRunsQuery.isError ? (
              <div
                className="flex h-full min-h-64 flex-col items-center justify-center rounded-xl border border-border bg-card p-8 text-center"
                data-testid="developer-debug-traces-empty"
              >
                <Icon
                  className="text-muted-foreground"
                  icon={Activity01Icon}
                  size={22}
                />
                <p className="mt-2.5 text-sm font-semibold text-foreground">
                  {t(m.tracesEmptyTitle)}
                </p>
                <p className="mt-1 max-w-md text-xs text-muted-foreground">
                  {t(m.tracesEmptyBody)}
                </p>
              </div>
            ) : (
              <div className="grid min-h-0 grid-cols-1 gap-3 lg:h-full lg:grid-cols-12">
                {/* Trace list */}
                <div className="flex max-h-60 flex-col overflow-hidden rounded-xl border border-border bg-card lg:col-span-3 lg:max-h-none">
                  <div className="space-y-2 border-b border-border p-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-foreground">
                        {t(m.tracesListTitle)}
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {traceEntries.length}
                      </span>
                    </div>
                    <div className="relative">
                      <Icon
                        className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                        icon={Search01Icon}
                        size={12}
                      />
                      <input
                        aria-label={t(m.tracesSearchPlaceholder)}
                        className="h-7 w-full rounded-lg border border-border bg-background pr-2 pl-7 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onChange={(event) => setTraceSearch(event.target.value)}
                        placeholder={t(m.tracesSearchPlaceholder)}
                        type="search"
                        value={traceSearch}
                      />
                    </div>
                    <div className="flex items-center gap-1">
                      {(["all", "running", "failed"] as const).map((status) => (
                        <button
                          aria-pressed={traceStatusFilter === status}
                          className={cn(
                            "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                            traceStatusFilter === status
                              ? "bg-accent text-foreground"
                              : "text-muted-foreground hover:bg-muted",
                          )}
                          key={status}
                          onClick={() => setTraceStatusFilter(status)}
                          type="button"
                        >
                          {status === "all"
                            ? t(m.tracesFilterAll)
                            : status === "running"
                              ? t(m.tracesFilterRunning)
                              : t(m.tracesFilterFailed)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto p-1.5">
                    {roomRunsQuery.isError ? (
                      <p
                        className="mb-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-2 text-[11px] text-(--app-status-danger-text)"
                        data-testid="developer-debug-runs-error"
                        role="alert"
                      >
                        {t(m.tracesRoomLoadFailed)}
                      </p>
                    ) : null}
                    {traceEntries.length === 0 ? (
                      <div className="px-3 py-8 text-center">
                        <p className="text-xs font-medium text-foreground">
                          {t(m.tracesEmptyTitle)}
                        </p>
                        <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                          {t(m.tracesEmptyBody)}
                        </p>
                      </div>
                    ) : (
                      <ul className="space-y-1">
                        {traceEntries.map((entry) => {
                          const selected = effectiveTarget?.id === entry.id;
                          return (
                            <li key={entry.id}>
                              <button
                                className={cn(
                                  "flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                                  selected
                                    ? "bg-accent text-foreground"
                                    : "text-foreground/90 hover:bg-muted/60",
                                )}
                                onClick={() => selectTraceTarget(entry)}
                                type="button"
                              >
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="truncate font-medium">
                                    {entry.agentName}
                                  </span>
                                  {entry.status ? (
                                    <StatusPill
                                      tone={
                                        entry.status === "aborted"
                                          ? "warning"
                                          : entry.status === "active"
                                            ? "info"
                                            : "neutral"
                                      }
                                    >
                                      {entry.status}
                                    </StatusPill>
                                  ) : null}
                                </div>
                                <span className="truncate font-mono text-[10.5px] text-muted-foreground">
                                  {entry.title ?? entry.id}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                </div>

                {/* Trace Inspector detail */}
                <div className="min-h-0 lg:col-span-9">
                  {!effectiveTarget ? (
                    <div className="flex h-full flex-col items-center justify-center rounded-xl border border-border bg-card p-8 text-center">
                      <Icon
                        className="text-muted-foreground"
                        icon={Activity01Icon}
                        size={22}
                      />
                      <p className="mt-2.5 text-sm font-semibold text-foreground">
                        {t(m.tracesEmptyTitle)}
                      </p>
                      <p className="mt-1 max-w-md text-xs text-muted-foreground">
                        {t(m.tracesEmptyBody)}
                      </p>
                    </div>
                  ) : traceStillLoading ? (
                    <div className="flex h-full items-center justify-center rounded-xl border border-border bg-card p-8 text-xs text-muted-foreground">
                      {t(m.tracesLoading)}
                    </div>
                  ) : traceBothFailed ? (
                    <div
                      className="flex h-full items-center justify-center rounded-xl border border-(--app-status-danger-border) bg-card p-8 text-xs text-(--app-status-danger-text)"
                      data-testid="developer-trace-load-error"
                      role="alert"
                    >
                      {t(m.tracesLoadFailed)}
                    </div>
                  ) : builtTrace ? (
                    <TraceInspectorView
                      key={builtTrace.traceId}
                      trace={builtTrace}
                      unlinkedRunNotice={unlinkedRunNotice}
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center rounded-xl border border-border bg-card p-8 text-xs text-muted-foreground">
                      {t(m.tracesLoadFailed)}
                    </div>
                  )}
                </div>
              </div>
            )
          ) : activeTab === "runtime" ? (
            <div className="workspace-scrollbar h-full space-y-4 overflow-y-auto pr-1">
              {/* Quick Actions */}
              <section className="rounded-xl border border-border bg-card p-4">
                <h3 className="text-xs font-semibold text-foreground">
                  {t(m.runtimeQuickActions)}
                </h3>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    data-testid="developer-debug-open-devtools"
                    disabled={!state.devToolsAvailable}
                    onClick={() => void handleOpenDevTools()}
                    size="compact"
                    title={
                      state.devToolsAvailable
                        ? t(m.openDevTools)
                        : t(m.openDevToolsWebOnly)
                    }
                    tone="secondary"
                  >
                    <Icon icon={CommandLineIcon} size={14} />
                    {t(m.openDevTools)}
                  </Button>
                  {typeof aboutApi?.revealPath === "function" ? (
                    <Button
                      onClick={() => void aboutApi.revealPath!("logs")}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={FolderOpenIcon} size={14} />
                      {t(m.openLogsFolder)}
                    </Button>
                  ) : null}
                  {typeof aboutApi?.restartApp === "function" ? (
                    <Button
                      onClick={() => void aboutApi.restartApp!()}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={RefreshIcon} size={14} />
                      {t(m.cdpRestartNow)}
                    </Button>
                  ) : null}
                </div>

                <div className="mt-4 flex items-center justify-between gap-3 border-t border-border pt-3">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">
                      {t(m.roomDiagnosticsLabel)}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      {t(m.roomDiagnosticsDescription)}
                    </p>
                  </div>
                  <input
                    aria-label={t(m.roomDiagnosticsLabel)}
                    checked={roomDiagOn}
                    className="agent-connector-switch"
                    data-testid="developer-debug-room-diagnostics-toggle"
                    onChange={(event) => {
                      const next = event.target.checked;
                      setRoomDiagOn(next);
                      setRoomDiagnosticsEnabled(next);
                    }}
                    role="switch"
                    type="checkbox"
                  />
                </div>
              </section>

              {/* Environment matrix */}
              <section className="rounded-xl border border-border bg-card p-4">
                <h3 className="text-xs font-semibold text-foreground">
                  {t(m.runtimeEnvironmentTitle)}
                </h3>
                <dl className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
                    <div className="min-w-0">
                      <dt className="text-[11px] text-muted-foreground">
                        {t(m.runtimeFieldClientId)}
                      </dt>
                      <dd className="truncate font-mono text-xs text-foreground">
                        {state.clientId || t(m.clientIdLoading)}
                      </dd>
                    </div>
                    <button
                      aria-label={t(m.copyClientId)}
                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                      disabled={!state.clientId}
                      onClick={() => void handleCopyClientId()}
                      type="button"
                    >
                      <Icon
                        icon={copiedClientId ? Tick02Icon : Copy01Icon}
                        size={14}
                      />
                    </button>
                  </div>
                  <EnvCell
                    hint={
                      state.isDesktop && state.cdpRuntime.source === "cli"
                        ? state.cdpRuntime.cliOverrideExitHint ===
                          "restart_clears_cli"
                          ? t(m.cdpCliExitPackagedMac)
                          : t(m.cdpCliExitRelaunch)
                        : state.isDesktop && state.restartRequired
                          ? `${state.savedCdpAddress} · ${t(m.cdpRestartNotice)}`
                          : undefined
                    }
                    label={t(m.runtimeFieldCdp)}
                    mono
                    value={cdpStatusSummary}
                  />
                  <EnvCell
                    label={t(m.runtimeFieldAppVersion)}
                    mono
                    value={
                      aboutQuery.data
                        ? `${aboutQuery.data.appVersion ?? "—"} / ${aboutQuery.data.shellVersion ?? "—"}`
                        : t(m.runtimeWebHost)
                    }
                  />
                  <EnvCell
                    label={t(m.runtimeFieldEngine)}
                    mono
                    value={
                      aboutQuery.data
                        ? `${aboutQuery.data.electronVersion || "—"} / ${aboutQuery.data.chromeVersion || "—"} / ${aboutQuery.data.nodeVersion || "—"}`
                        : navigator.userAgent.slice(0, 64)
                    }
                  />
                  <EnvCell
                    label={t(m.runtimeFieldServer)}
                    mono
                    value={
                      aboutQuery.data?.serverUrl
                        ? `${aboutQuery.data.serverUrl} (${aboutQuery.data.serverMode ?? "local"})`
                        : window.location.origin
                    }
                  />
                  <EnvCell
                    label={t(m.runtimeFieldDaemon)}
                    mono
                    value={
                      aboutQuery.data
                        ? `${aboutQuery.data.daemonRuntime ?? "—"} (${aboutQuery.data.daemonBridge ?? "—"})`
                        : "—"
                    }
                  />
                  <EnvCell
                    label={t(m.runtimeFieldAirgap)}
                    value={
                      airgap.enabled
                        ? t(m.runtimeAirgapOn)
                        : t(m.runtimeAirgapOff)
                    }
                  />
                  <EnvCell
                    label={t(m.runtimeFieldActiveOps)}
                    mono
                    value={String(aboutQuery.data?.activeOperations ?? 0)}
                  />
                </dl>
              </section>
            </div>
          ) : (
            <div className="workspace-scrollbar h-full space-y-4 overflow-y-auto pr-1">
              {/* Failed / interrupted runs */}
              <section className="rounded-xl border border-border bg-card p-4">
                <h3 className="text-xs font-semibold text-foreground">
                  {t(m.eventsFailedRunsTitle)}
                </h3>
                {roomRunsQuery.isError ? (
                  <p
                    className="mt-2 text-xs text-(--app-status-danger-text)"
                    role="alert"
                  >
                    {t(m.tracesRoomLoadFailed)}
                  </p>
                ) : failedRuns.length === 0 ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(m.eventsNoFailedRuns)}
                  </p>
                ) : (
                  <ul className="mt-2.5 divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {failedRuns.map((run) => (
                      <li
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        key={run.run_id}
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium text-foreground">
                            {run.agent?.display_name ?? "Agent"} ·{" "}
                            <span className="font-mono text-(--app-status-danger-text)">
                              {run.failure?.code ??
                                run.stop_reason ??
                                "aborted"}
                            </span>
                          </p>
                          {run.failure?.detail ? (
                            <p className="truncate text-[11px] text-muted-foreground">
                              {run.failure.detail}
                            </p>
                          ) : null}
                        </div>
                        <Button
                          onClick={() =>
                            openTraceTarget({
                              id: run.run_id,
                              roomId: run.room_id,
                              runId: run.run_id,
                              agentName: run.agent?.display_name ?? "Agent",
                              title: run.visibility_title,
                              createdAt: run.created_at,
                            })
                          }
                          size="compact"
                          tone="ghost"
                        >
                          {t(m.inspectTrace)}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Recent local network activity */}
              <section className="rounded-xl border border-border bg-card p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t(m.eventsNetworkTitle)}
                  </h3>
                  <Button
                    onClick={() => void networkActivityQuery.refetch()}
                    size="compact"
                    tone="ghost"
                  >
                    <Icon icon={RefreshIcon} size={12} />
                    {t(m.eventsRefresh)}
                  </Button>
                </div>
                {!networkActivityQuery.data ||
                networkActivityQuery.data.length === 0 ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(m.eventsNoNetwork)}
                  </p>
                ) : (
                  <ul className="mt-2.5 divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {networkActivityQuery.data.map((ev) => (
                      <li
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        key={ev.id}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <StatusPill
                            tone={
                              ev.state === "blocked" || ev.state === "failed"
                                ? "warning"
                                : ev.boundary === "local"
                                  ? "success"
                                  : "neutral"
                            }
                          >
                            {ev.state}
                          </StatusPill>
                          <span className="truncate font-mono text-foreground">
                            {ev.target}
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            {ev.source} · {ev.kind} ({ev.boundary})
                          </span>
                        </div>
                        {ev.reason ? (
                          <span className="font-mono text-[11px] text-(--app-status-warning-text)">
                            {ev.reason}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function EnvCell({
  hint,
  label,
  mono,
  value,
}: {
  readonly hint?: string;
  readonly label: string;
  readonly mono?: boolean;
  readonly value: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "mt-0.5 truncate text-xs font-medium text-foreground",
          mono && "font-mono tabular-nums",
        )}
        title={value}
      >
        {value}
      </dd>
      {hint ? (
        <p className="mt-0.5 truncate text-[11px] text-(--app-status-warning-text)">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
