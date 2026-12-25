import "@/app/library-surface.css";
import {
  AirplaneModeIcon,
  Alert02Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  ComputerTerminal01Icon,
  RefreshIcon,
  Search01Icon,
  SparklesIcon,
  WifiDisconnected01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import {
  createHerdrCoreClient,
  getDesktopHerdrCoreApi,
} from "@/features/herdr-core/api";
import { CopyValueButton } from "@/features/local-computer/computer-setup-instructions";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cliToolsMessages as m } from "../cli-tools-lingerx.messages";
import { CliToolsLogDrawer } from "../cli-tools-lingerx/cli-tools-log-drawer";
import {
  allocateCliToolsGeneration,
  cancelLocalCliToolJob,
  classifyCliToolsHttpError,
  CLI_TOOL_CATEGORY_ORDER,
  CLI_TOOL_JOB_POLL_INTERVAL_MS,
  CURATED_CLI_TOOL_COUNT,
  FEATURED_CLI_TOOL_IDS,
  fetchLocalCliToolJob,
  fetchLocalCliToolsStatus,
  HOMEBREW_INSTALL_COMMAND,
  isCliToolsOfflineError,
  isCliToolsUnsupportedError,
  isManagedCliToolId,
  isTerminalCliToolJobStatus,
  isToolNeedsAttention,
  isToolReadyForAgents,
  localCliToolsQueryKey,
  localCliToolsQueryOptions,
  NODEJS_DOWNLOAD_URL,
  partitionCliToolsSnapshot,
  startLocalCliToolJob,
  type CliToolCategory,
  type CliToolEntry,
  type CliToolInstallerPreference,
  type CliToolJobAction,
  type CliToolJobResponse,
} from "../cli-tools-lingerx/cli-tools-queries";
import { CliToolsRow } from "../cli-tools-lingerx/cli-tools-row";
import { ToolPanelShell } from "./tool-panel-shell";

const LazyHerdrCoreComputerDialog = lazy(() =>
  import("@/features/herdr-core/herdr-core-computer-drawer").then((mod) => ({
    default: mod.HerdrCoreComputerDialog,
  })),
);

type CliToolsFilter = "all" | "featured" | "installed" | "attention";

interface ActiveJobDrawerState {
  readonly action: CliToolJobAction;
  readonly commandPreview: string;
  readonly computerId: string;
  readonly connectionGen: number;
  readonly jobId: string;
  readonly open: boolean;
  readonly startedAtMs: number;
  readonly tenantId: string;
  readonly toolId: string;
  readonly toolName: string;
}

interface ScopedUninstallTarget {
  readonly computerId: string;
  readonly connectionGen: number;
  readonly tenantId: string;
  readonly tool: CliToolEntry;
}

interface ScopedTerminalDialogState {
  readonly computerId: string;
  readonly computerName: string;
  readonly connectionGen: number;
  readonly initialAddress: string;
}

const MAX_CONSECUTIVE_POLL_ERRORS = 5;

function categoryHeading(category: CliToolCategory, t: Translate): string {
  switch (category) {
    case "code":
      return t(m.categoryCode);
    case "knowledge":
      return t(m.categoryKnowledge);
    case "cloud":
      return t(m.categoryCloud);
    case "infra":
      return t(m.categoryInfra);
  }
}

function formatActionError(
  error: unknown,
  t: Translate,
  fallback: "start" | "cancel" = "start",
): string {
  switch (classifyCliToolsHttpError(error)) {
    case "invalid_request":
      return t(m.errorInvalidRequest);
    case "airgap_blocked":
      return t(m.errorAirgapBlocked);
    case "forbidden":
      return t(m.errorForbidden);
    case "job_not_found":
      return t(m.errorJobNotFound);
    case "unsupported_daemon":
      return t(m.errorUnsupported);
    case "job_conflict":
      return t(m.errorJobConflict);
    case "package_manager_missing":
      return t(m.errorPackageManagerMissing);
    case "unsupported_platform":
      return t(m.errorUnsupportedPlatform);
    case "daemon_request_failed":
      return t(m.errorComputerRequestFailed);
    case "computer_offline":
      return t(m.errorOffline);
    case "timeout":
      return t(m.errorRequestTimeout);
    default:
      return t(
        fallback === "cancel" ? m.errorCancelFailed : m.errorStartFailed,
      );
  }
}

export function ToolCliToolsPanel() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const interfaceMode = useInterfaceMode();
  const desktop = useDesktopComputer();

  const isEverydayMode = Boolean(interfaceMode?.simple);
  const isEngineeringMode = !isEverydayMode;

  const queryComputerId = searchParams.get("computer")?.trim() || undefined;
  const activeComputer = useActiveComputer({
    queryComputerId,
    onSelectQueryComputer: (nextId) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("computer", nextId);
          return next;
        },
        { replace: true },
      );
    },
  });

  const computer = activeComputer.selectedComputer;
  const computerId = activeComputer.computerId ?? "";
  const isOnline = computer?.status === "online";
  const isDesktopLocalComputer = Boolean(
    desktop?.status?.computerId && desktop.status.computerId === computerId,
  );
  const computersHref = `/t/${encodeURIComponent(tenantId)}/settings/computers`;

  // Monotonic generation scoped strictly to (tenantId, computerId, isOnline)
  // so computer switches or disconnects immediately discard stale responses,
  // job polls, drawers, and confirmation modals.
  const scopeKey = `${tenantId}\0${computerId}\0${isOnline ? "1" : "0"}`;
  const [scopeGen, setScopeGen] = useState(() => ({
    gen: allocateCliToolsGeneration(),
    scopeKey,
  }));
  const connectionGen =
    scopeGen.scopeKey === scopeKey
      ? scopeGen.gen
      : allocateCliToolsGeneration();
  if (scopeGen.scopeKey !== scopeKey) {
    setScopeGen({ gen: connectionGen, scopeKey });
  }
  const activeGenRef = useRef<number | null>(connectionGen);

  const [manualFilterState, setManualFilterState] = useState<{
    readonly everyday: boolean;
    readonly filter: CliToolsFilter;
  } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [guideOpen, setGuideOpen] = useState(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [startingTool, setStartingTool] = useState<{
    readonly action: CliToolJobAction;
    readonly toolId: string;
  } | null>(null);
  const [installerPrefs, setInstallerPrefs] = useState<
    Readonly<Record<string, CliToolInstallerPreference>>
  >({});

  const [activeJob, setActiveJob] = useState<ActiveJobDrawerState | null>(null);
  const [jobSnapshot, setJobSnapshot] = useState<CliToolJobResponse | null>(
    null,
  );
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelledServerJobIds, setCancelledServerJobIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [pollResumeSeq, setPollResumeSeq] = useState(0);
  const [pendingUninstall, setPendingUninstall] =
    useState<ScopedUninstallTarget | null>(null);
  const [launchingTerminalToolId, setLaunchingTerminalToolId] = useState<
    string | null
  >(null);
  const [terminalDialog, setTerminalDialog] =
    useState<ScopedTerminalDialogState | null>(null);

  const brewCmdRef = useRef<HTMLElement>(null);
  const pollCursorRef = useRef<number>(0);
  const pollControllerRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const lastPolledJobIdRef = useRef<string | null>(null);

  const abortActivePoll = useCallback(() => {
    pollControllerRef.current?.abort();
    pollControllerRef.current = null;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const activeFilter: CliToolsFilter =
    manualFilterState && manualFilterState.everyday === isEverydayMode
      ? manualFilterState.filter
      : isEverydayMode
        ? "featured"
        : "all";

  const setManualFilter = (filter: CliToolsFilter | null) => {
    setManualFilterState(filter ? { everyday: isEverydayMode, filter } : null);
  };

  const activeQueryKey = localCliToolsQueryKey(
    tenantId,
    computerId,
    connectionGen,
  );

  const statusQuery = useQuery({
    ...localCliToolsQueryOptions(
      client.api,
      tenantId,
      computerId,
      connectionGen,
    ),
    enabled: Boolean(tenantId && computerId && isOnline),
  });

  // Progressive herdr-core status check: silent when unavailable/not installed.
  const desktopHerdrApi = useMemo(() => getDesktopHerdrCoreApi(), []);
  const herdrBridgeQuery = useQuery({
    queryKey: ["herdr-core", "desktop-bridge"] as const,
    queryFn: () => desktopHerdrApi!.getBridge(),
    enabled: Boolean(
      isDesktopLocalComputer && isOnline && desktopHerdrApi && computerId,
    ),
    retry: false,
    staleTime: 30_000,
  });

  const herdrClient = useMemo(() => {
    if (!computerId || !isOnline) return null;
    return createHerdrCoreClient({
      computerId,
      directBridge: isDesktopLocalComputer
        ? (herdrBridgeQuery.data ?? null)
        : null,
      teamHubApi: client.api,
    });
  }, [
    client.api,
    computerId,
    herdrBridgeQuery.data,
    isDesktopLocalComputer,
    isOnline,
  ]);

  const herdrStatusQuery = useQuery({
    queryKey: [
      "cli-tools",
      "herdr-status",
      computerId,
      connectionGen,
      herdrClient?.transportMode ?? "none",
    ] as const,
    queryFn: ({ signal }) => herdrClient!.getStatus(signal),
    enabled: Boolean(herdrClient && isOnline),
    retry: false,
    staleTime: 30_000,
  });
  const herdrOnline = Boolean(herdrStatusQuery.data?.available);

  // Reset all transient scoped state on computer / tenant / online transition.
  useEffect(() => {
    activeGenRef.current = connectionGen;
    abortActivePoll();
    pollCursorRef.current = 0;
    lastPolledJobIdRef.current = null;
    if (tenantId && computerId && !isOnline) {
      queryClient.removeQueries({
        queryKey: localCliToolsQueryKey(tenantId, computerId),
      });
    }
    setActionError(null);
    setManualRefreshing(false);
    setStartingTool(null);
    setInstallerPrefs({});
    setActiveJob(null);
    setJobSnapshot(null);
    setCancellingJobId(null);
    setCancelError(null);
    setCancelledServerJobIds(new Set());
    setPollResumeSeq(0);
    setPendingUninstall(null);
    setLaunchingTerminalToolId(null);
    setTerminalDialog(null);
    setGuideOpen(false);
    return () => {
      activeGenRef.current = null;
      abortActivePoll();
    };
  }, [
    abortActivePoll,
    computerId,
    connectionGen,
    isOnline,
    queryClient,
    tenantId,
  ]);

  const refreshStatusSnapshot = (gen: number) => {
    if (!tenantId || !computerId) return;
    void fetchLocalCliToolsStatus(client.api, tenantId, computerId, {
      refresh: true,
    })
      .then((fresh) => {
        if (activeGenRef.current !== gen) return;
        queryClient.setQueryData(
          localCliToolsQueryKey(tenantId, computerId, gen),
          fresh,
        );
      })
      .catch(() => {
        if (activeGenRef.current !== gen) return;
        void queryClient.invalidateQueries({
          queryKey: localCliToolsQueryKey(tenantId, computerId, gen),
        });
      });
  };

  const refreshStatusFromEffect = useEffectEvent((gen: number) => {
    refreshStatusSnapshot(gen);
  });

  // Incremental 1.5s job polling keyed strictly on resource identity.
  const isActiveJobTerminal = Boolean(
    activeJob &&
    jobSnapshot &&
    jobSnapshot.job_id === activeJob.jobId &&
    isTerminalCliToolJobStatus(jobSnapshot.status),
  );
  const pollingJobId =
    activeJob &&
    !isActiveJobTerminal &&
    activeJob.connectionGen === connectionGen &&
    activeJob.computerId === computerId &&
    activeJob.tenantId === tenantId
      ? activeJob.jobId
      : null;

  const stopPollingWithError = useEffectEvent(
    (error: unknown, shouldRefresh: boolean) => {
      abortActivePoll();
      lastPolledJobIdRef.current = null;
      setActionError(formatActionError(error, t));
      setActiveJob(null);
      setJobSnapshot(null);
      if (shouldRefresh) {
        refreshStatusSnapshot(connectionGen);
      }
    },
  );

  useEffect(() => {
    if (!pollingJobId || !tenantId || !computerId) return;

    let cancelled = false;
    let consecutiveErrors = 0;
    if (lastPolledJobIdRef.current !== pollingJobId) {
      lastPolledJobIdRef.current = pollingJobId;
      pollCursorRef.current = 0;
    }

    const pollOnce = async () => {
      pollControllerRef.current?.abort();
      const controller = new AbortController();
      pollControllerRef.current = controller;
      const requestCursor = pollCursorRef.current;

      try {
        const response = await fetchLocalCliToolJob(
          client.api,
          tenantId,
          computerId,
          pollingJobId,
          {
            cursor: requestCursor,
            signal: controller.signal,
          },
        );
        if (
          cancelled ||
          controller.signal.aborted ||
          activeGenRef.current !== connectionGen
        ) {
          return;
        }

        consecutiveErrors = 0;
        const incomingLines = Array.isArray(response.log_lines)
          ? response.log_lines
          : [];
        const responseNextCursor =
          response.next_cursor ?? requestCursor + incomingLines.length;
        if (
          requestCursor < pollCursorRef.current ||
          responseNextCursor < pollCursorRef.current
        ) {
          return;
        }
        pollCursorRef.current = Math.max(
          pollCursorRef.current,
          responseNextCursor,
        );

        setJobSnapshot((prev) => {
          if (
            prev &&
            prev.job_id === response.job_id &&
            isTerminalCliToolJobStatus(prev.status)
          ) {
            return prev;
          }
          const priorLines =
            prev && prev.job_id === response.job_id ? prev.log_lines : [];
          return {
            ...response,
            log_lines: [...priorLines, ...incomingLines],
          };
        });

        if (isTerminalCliToolJobStatus(response.status)) {
          refreshStatusFromEffect(connectionGen);
          return;
        }
      } catch (error) {
        if (
          cancelled ||
          controller.signal.aborted ||
          activeGenRef.current !== connectionGen ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          return;
        }
        // Stop polling cleanly on terminal contract/transport errors or after the transient retry ceiling.
        const kind = classifyCliToolsHttpError(error);
        const isTerminalPollError =
          kind === "unsupported_daemon" ||
          kind === "computer_offline" ||
          kind === "job_not_found" ||
          kind === "forbidden" ||
          kind === "invalid_request";
        consecutiveErrors += 1;
        if (
          isTerminalPollError ||
          consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS
        ) {
          const shouldRefresh =
            kind !== "unsupported_daemon" && kind !== "computer_offline";
          stopPollingWithError(error, shouldRefresh);
          return;
        }
      }

      if (
        !cancelled &&
        !controller.signal.aborted &&
        activeGenRef.current === connectionGen
      ) {
        pollTimerRef.current = window.setTimeout(() => {
          pollTimerRef.current = null;
          void pollOnce();
        }, CLI_TOOL_JOB_POLL_INTERVAL_MS);
      }
    };

    void pollOnce();

    return () => {
      cancelled = true;
      abortActivePoll();
    };
  }, [
    abortActivePoll,
    client.api,
    computerId,
    connectionGen,
    pollResumeSeq,
    pollingJobId,
    tenantId,
  ]);

  const handleManualRefresh = async () => {
    if (!tenantId || !computerId || !isOnline || manualRefreshing) return;
    const gen = connectionGen;
    setManualRefreshing(true);
    setActionError(null);
    try {
      const fresh = await fetchLocalCliToolsStatus(
        client.api,
        tenantId,
        computerId,
        { refresh: true },
      );
      if (activeGenRef.current !== gen) return;
      queryClient.setQueryData(activeQueryKey, fresh);
    } catch (error) {
      if (activeGenRef.current !== gen) return;
      if (!isCliToolsUnsupportedError(error)) {
        setActionError(formatActionError(error, t));
      } else {
        void statusQuery.refetch();
      }
    } finally {
      if (activeGenRef.current === gen) {
        setManualRefreshing(false);
      }
    }
  };

  const handleStartJob = async (
    tool: CliToolEntry,
    action: CliToolJobAction,
    installer?: CliToolInstallerPreference,
  ) => {
    if (!tenantId || !computerId || !isOnline) return;
    if (!isManagedCliToolId(tool.id)) return;
    const gen = connectionGen;
    setActionError(null);
    setCancelError(null);
    setStartingTool({ action, toolId: tool.id });
    try {
      const started = await startLocalCliToolJob(
        client.api,
        tenantId,
        computerId,
        {
          action,
          ...(installer && action !== "uninstall" ? { installer } : {}),
          tool_id: tool.id,
        },
      );
      if (activeGenRef.current !== gen) return;
      setPendingUninstall(null);
      lastPolledJobIdRef.current = null;
      pollCursorRef.current = 0;
      const parsedStart = Date.parse(started.started_at);
      setJobSnapshot({
        action: started.action,
        command_preview: started.command_preview,
        installer: started.installer,
        job_id: started.job_id,
        log_lines: [],
        next_cursor: 0,
        started_at: started.started_at,
        status: started.status,
        tool_id: started.tool_id,
      });
      setActiveJob({
        action: started.action,
        commandPreview: started.command_preview,
        computerId,
        connectionGen: gen,
        jobId: started.job_id,
        open: true,
        startedAtMs: Number.isFinite(parsedStart) ? parsedStart : Date.now(),
        tenantId,
        toolId: tool.id,
        toolName: tool.display_name,
      });
    } catch (error) {
      if (activeGenRef.current !== gen) return;
      if (action === "uninstall") {
        setPendingUninstall(null);
      }
      setActionError(formatActionError(error, t));
    } finally {
      if (activeGenRef.current === gen) {
        setStartingTool(null);
      }
    }
  };

  const handleCancelActiveJob = async (jobIdOverride?: string) => {
    const targetJobId = jobIdOverride ?? activeJob?.jobId;
    if (!targetJobId || !tenantId || !computerId || cancellingJobId !== null) {
      return;
    }
    const gen = connectionGen;
    const isCancellingActiveJob = Boolean(
      activeJob &&
      activeJob.connectionGen === gen &&
      activeJob.jobId === targetJobId,
    );
    const drawerIsOpen = Boolean(isCancellingActiveJob && activeJob?.open);

    if (isCancellingActiveJob) {
      abortActivePoll();
    }

    setCancellingJobId(targetJobId);
    if (drawerIsOpen) {
      setCancelError(null);
    } else {
      setActionError(null);
    }
    try {
      const updated = await cancelLocalCliToolJob(
        client.api,
        tenantId,
        computerId,
        targetJobId,
      );
      if (activeGenRef.current !== gen) return;
      const fullLines = Array.isArray(updated.log_lines)
        ? updated.log_lines
        : [];
      const isTerminal = isTerminalCliToolJobStatus(updated.status);
      if (isTerminal) {
        setCancelledServerJobIds((prev) => {
          if (prev.has(targetJobId)) return prev;
          const next = new Set(prev);
          next.add(targetJobId);
          return next;
        });
      }
      if (isCancellingActiveJob) {
        pollCursorRef.current = updated.next_cursor ?? fullLines.length;
        setJobSnapshot({
          ...updated,
          log_lines: fullLines,
        });
        if (!isTerminal) {
          setPollResumeSeq((n) => n + 1);
        }
      } else if (!activeJob) {
        setJobSnapshot({
          ...updated,
          log_lines: fullLines,
        });
      }
      if (isTerminal) {
        refreshStatusSnapshot(gen);
      }
    } catch (error) {
      if (activeGenRef.current !== gen) return;
      const message = formatActionError(error, t, "cancel");
      if (drawerIsOpen) {
        setCancelError(message);
      } else {
        setActionError(message);
      }
      if (isCancellingActiveJob) {
        setPollResumeSeq((n) => n + 1);
      }
    } finally {
      if (activeGenRef.current === gen) {
        setCancellingJobId(null);
      }
    }
  };

  const handleViewLog = (tool: CliToolEntry) => {
    if (
      activeJob &&
      activeJob.toolId === tool.id &&
      activeJob.connectionGen === connectionGen &&
      (!tool.active_job_id || activeJob.jobId === tool.active_job_id)
    ) {
      setActiveJob({ ...activeJob, open: true });
      return;
    }
    if (tool.active_job_id) {
      lastPolledJobIdRef.current = null;
      pollCursorRef.current = 0;
      setJobSnapshot(null);
      setActiveJob({
        action: "install",
        commandPreview: "",
        computerId,
        connectionGen,
        jobId: tool.active_job_id,
        open: true,
        startedAtMs: Date.now(),
        tenantId,
        toolId: tool.id,
        toolName: tool.display_name,
      });
    }
  };

  const handleSignInInTerminal = async (
    tool: CliToolEntry,
    command: string,
  ) => {
    if (!herdrClient || !computer || launchingTerminalToolId) return;
    const gen = connectionGen;
    setActionError(null);
    setLaunchingTerminalToolId(tool.id);
    try {
      const launched = await herdrClient.launchTerminal({
        keep: true,
        line: command,
        name: `${tool.display_name} sign-in`,
      });
      if (activeGenRef.current !== gen) return;
      setTerminalDialog({
        computerId: computer.computer_id,
        computerName: computer.display_name,
        connectionGen: gen,
        initialAddress: launched.terminal.address,
      });
    } catch {
      if (activeGenRef.current !== gen) return;
      setActionError(t(m.errorTerminalLaunchFailed));
    } finally {
      if (activeGenRef.current === gen) {
        setLaunchingTerminalToolId(null);
      }
    }
  };

  const snapshot = statusQuery.data;
  const { curatedTools, companionTool, allCliEnhanced } = useMemo(
    () => partitionCliToolsSnapshot(snapshot),
    [snapshot],
  );

  const airgapEnabled = Boolean(snapshot?.airgap_enabled);
  const brewInfo = snapshot?.prerequisites?.brew;
  const npmInfo = snapshot?.prerequisites?.npm;
  const missingAnyPrerequisite = Boolean(
    snapshot &&
    ((brewInfo && !brewInfo.installed) || (npmInfo && !npmInfo.installed)),
  );

  const readyCount = useMemo(
    () => curatedTools.filter(isToolReadyForAgents).length,
    [curatedTools],
  );
  const totalCuratedCount =
    curatedTools.length > 0 ? curatedTools.length : CURATED_CLI_TOOL_COUNT;

  const runningToolId =
    activeJob &&
    activeJob.connectionGen === connectionGen &&
    (!jobSnapshot || jobSnapshot.status === "running")
      ? activeJob.toolId
      : null;

  const normalizedSearch = searchQuery.trim().toLocaleLowerCase();

  const filteredTools = useMemo(() => {
    return curatedTools.filter((tool) => {
      if (isEverydayMode && tool.category === "infra") {
        return false;
      }
      if (activeFilter === "featured") {
        if (!tool.featured && !FEATURED_CLI_TOOL_IDS.has(tool.id)) return false;
      } else if (activeFilter === "installed") {
        if (!tool.installed) return false;
      } else if (activeFilter === "attention") {
        if (!isToolNeedsAttention(tool)) return false;
      }
      if (!normalizedSearch) return true;
      const haystacks = [
        tool.id,
        tool.display_name,
        tool.binary,
        tool.category,
        ...(tool.current_context ? Object.values(tool.current_context) : []),
      ];
      return haystacks.some((value) =>
        value.toLocaleLowerCase().includes(normalizedSearch),
      );
    });
  }, [activeFilter, curatedTools, isEverydayMode, normalizedSearch]);

  const groupedTools = useMemo(() => {
    const groups: Array<{
      readonly category: CliToolCategory;
      readonly tools: readonly CliToolEntry[];
    }> = [];
    for (const category of CLI_TOOL_CATEGORY_ORDER) {
      if (isEverydayMode && category === "infra") continue;
      const tools = filteredTools.filter((tool) => tool.category === category);
      if (tools.length > 0) {
        groups.push({ category, tools });
      }
    }
    return groups;
  }, [filteredTools, isEverydayMode]);

  const isUnsupported = Boolean(
    statusQuery.isError && isCliToolsUnsupportedError(statusQuery.error),
  );
  const isQueryOffline = Boolean(
    statusQuery.isError && isCliToolsOfflineError(statusQuery.error),
  );

  const headerActions = (
    <>
      {activeComputer.pickerOptions.length > 1 && computerId ? (
        <ComputerPicker
          onSelect={activeComputer.selectComputer}
          options={activeComputer.pickerOptions}
          value={computerId}
        />
      ) : null}
      {isOnline && computerId ? (
        <Button
          data-testid="cli-tools-refresh"
          disabled={manualRefreshing || statusQuery.isLoading}
          loading={manualRefreshing}
          onClick={() => void handleManualRefresh()}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={RefreshIcon} size={14} />
          <span>
            {t(manualRefreshing ? m.refreshingAction : m.refreshAction)}
          </span>
        </Button>
      ) : null}
    </>
  );

  return (
    <ToolPanelShell
      actions={headerActions}
      description={t(m.pageDescription)}
      testId="tool-panel-cli-tools"
      title={t(m.pageTitle)}
    >
      {activeComputer.isLoading ? (
        <div aria-label={t(m.loadingTools)} className="space-y-4" role="status">
          <Skeleton className="h-12 w-full rounded-2xl" />
          <Skeleton className="h-44 w-full rounded-2xl" />
        </div>
      ) : activeComputer.computers.length === 0 ? (
        <SettingsCard divided={false}>
          <div
            className="flex flex-col items-start gap-3 px-4 py-4"
            data-testid="cli-tools-no-computers"
          >
            <div className="flex items-center gap-2.5">
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={ComputerTerminal01Icon} size={16} />
              </span>
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t(m.noComputersTitle)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(m.noComputersDescription)}
                </p>
              </div>
            </div>
            <Link
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              to={computersHref}
            >
              <span>{t(m.goToComputersAction)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </Link>
          </div>
        </SettingsCard>
      ) : !isOnline || isQueryOffline ? (
        <SettingsCard divided={false}>
          <div
            className="flex items-start gap-3 px-4 py-4"
            data-testid="cli-tools-offline-card"
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
              <Icon icon={WifiDisconnected01Icon} size={16} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.offlineTitle)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.offlineDescription)}
              </p>
            </div>
          </div>
        </SettingsCard>
      ) : statusQuery.isLoading ? (
        <div aria-label={t(m.loadingTools)} className="space-y-4" role="status">
          <Skeleton className="h-12 w-full rounded-2xl" />
          <Skeleton className="h-44 w-full rounded-2xl" />
        </div>
      ) : isUnsupported ? (
        <SettingsCard divided={false}>
          <div
            className="flex flex-col items-start gap-3 px-4 py-4"
            data-testid="cli-tools-unsupported-card"
          >
            <div className="flex items-start gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={Alert02Icon} size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">
                  {t(m.unsupportedTitle)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(m.unsupportedDescription)}
                </p>
              </div>
            </div>
            <Link
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              to={computersHref}
            >
              <span>{t(m.goToComputersAction)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </Link>
          </div>
        </SettingsCard>
      ) : statusQuery.isError ? (
        <SettingsCard divided={false}>
          <div
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
            data-testid="cli-tools-error-card"
          >
            <div className="flex items-start gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={Alert02Icon} size={16} />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  {t(m.loadErrorTitle)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(m.loadErrorDescription)}
                </p>
              </div>
            </div>
            <Button
              onClick={() => void statusQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.retryAction)}
            </Button>
          </div>
        </SettingsCard>
      ) : (
        <>
          {/* Compact single-line summary strip + filter bar */}
          <SettingsCard divided={false}>
            <div
              className="flex flex-col gap-3 px-4 py-3"
              data-testid="cli-tools-summary-strip"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span
                    className="text-sm font-medium text-foreground tabular-nums"
                    data-testid="cli-tools-ready-count"
                  >
                    {t(m.readySummary, {
                      ready: readyCount,
                      total: totalCuratedCount,
                    })}
                  </span>

                  {brewInfo ? (
                    <SettingsStatusBadge
                      data-testid="cli-tools-prereq-brew"
                      tone={brewInfo.installed ? "neutral" : "warning"}
                    >
                      {brewInfo.installed
                        ? brewInfo.version
                          ? t(m.prerequisiteReady, {
                              name: "Homebrew",
                              version: brewInfo.version,
                            })
                          : t(m.prerequisiteInstalled, { name: "Homebrew" })
                        : t(m.prerequisiteMissing, { name: "Homebrew" })}
                    </SettingsStatusBadge>
                  ) : null}

                  {npmInfo ? (
                    <SettingsStatusBadge
                      data-testid="cli-tools-prereq-npm"
                      tone={npmInfo.installed ? "neutral" : "warning"}
                    >
                      {npmInfo.installed
                        ? npmInfo.version
                          ? t(m.prerequisiteReady, {
                              name: "npm",
                              version: npmInfo.version,
                            })
                          : t(m.prerequisiteInstalled, { name: "npm" })
                        : t(m.prerequisiteMissing, { name: "npm" })}
                    </SettingsStatusBadge>
                  ) : null}

                  {missingAnyPrerequisite ? (
                    <button
                      aria-expanded={guideOpen}
                      className="text-xs font-medium text-foreground/80 underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid="cli-tools-prereq-guide-toggle"
                      onClick={() => setGuideOpen((open) => !open)}
                      type="button"
                    >
                      {t(
                        guideOpen
                          ? m.prerequisiteGuideCollapse
                          : m.prerequisiteGuideShow,
                      )}
                    </button>
                  ) : null}

                  {allCliEnhanced ? (
                    <SettingsStatusBadge
                      data-testid="cli-tools-all-cli-badge"
                      tone="neutral"
                    >
                      <Icon icon={SparklesIcon} size={12} />
                      <span>{t(m.enhancedByAllCli)}</span>
                    </SettingsStatusBadge>
                  ) : null}
                </div>

                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 sm:w-44 sm:flex-none focus-within:ring-2 focus-within:ring-ring">
                    <span className="shrink-0 text-muted-foreground">
                      <Icon icon={Search01Icon} size={13} />
                    </span>
                    <input
                      aria-label={t(m.searchAriaLabel)}
                      className="h-full w-full min-w-0 bg-transparent text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none"
                      data-testid="cli-tools-search"
                      onChange={(event) => setSearchQuery(event.target.value)}
                      placeholder={t(m.searchPlaceholder)}
                      type="search"
                      value={searchQuery}
                    />
                  </div>
                  <div
                    aria-label={t(m.filterAriaLabel)}
                    className="flex flex-wrap items-center gap-1"
                    role="group"
                  >
                    {(
                      [
                        { id: "all", label: m.filterAll },
                        { id: "featured", label: m.filterFeatured },
                        { id: "installed", label: m.filterInstalled },
                        { id: "attention", label: m.filterAttention },
                      ] as const
                    ).map((pill) => {
                      const active = activeFilter === pill.id;
                      return (
                        <button
                          aria-pressed={active}
                          className={cn(
                            "inline-flex h-7 items-center rounded-full px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            active
                              ? "bg-foreground text-background"
                              : "bg-muted text-muted-foreground hover:text-foreground",
                          )}
                          data-testid={`cli-tools-filter-${pill.id}`}
                          key={pill.id}
                          onClick={() => setManualFilter(pill.id)}
                          type="button"
                        >
                          {t(pill.label)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {missingAnyPrerequisite && guideOpen ? (
                <div
                  className="space-y-3 rounded-xl border border-border/70 bg-muted/50 px-3 py-3 text-xs"
                  data-testid="cli-tools-prereq-guide"
                >
                  <p className="font-medium text-foreground">
                    {t(m.prerequisiteGuideTitle)}
                  </p>
                  {brewInfo && !brewInfo.installed ? (
                    <div className="space-y-1.5">
                      <p className="text-muted-foreground">
                        {t(m.prerequisiteBrewHint)}
                      </p>
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
                        <code
                          className="min-w-0 flex-1 font-mono text-xs text-foreground [overflow-wrap:anywhere]"
                          ref={brewCmdRef}
                        >
                          {HOMEBREW_INSTALL_COMMAND}
                        </code>
                        <CopyValueButton
                          selectionTargetRef={brewCmdRef}
                          value={HOMEBREW_INSTALL_COMMAND}
                        />
                      </div>
                    </div>
                  ) : null}
                  {npmInfo && !npmInfo.installed ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-muted-foreground">
                        {t(m.prerequisiteNpmHint)}
                      </p>
                      <a
                        className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
                        href={NODEJS_DOWNLOAD_URL}
                        rel="noreferrer"
                        target="_blank"
                      >
                        <span>{t(m.prerequisiteNpmLinkLabel)}</span>
                        <Icon icon={ArrowUpRight01Icon} size={13} />
                      </a>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {isEverydayMode ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="cli-tools-everyday-hint"
                >
                  {t(m.everydayModeHint)}
                </p>
              ) : null}
            </div>
          </SettingsCard>

          {/* Airgap (Flight Mode) notice banner */}
          {airgapEnabled ? (
            <SettingsCard divided={false}>
              <div
                className="flex items-start gap-3 px-4 py-3"
                data-testid="cli-tools-airgap-banner"
                role="status"
              >
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--app-status-warning-surface)] text-app-warning">
                  <Icon icon={AirplaneModeIcon} size={16} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">
                    {t(m.airgapBannerTitle)}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t(m.airgapBannerDescription)}
                  </p>
                </div>
              </div>
            </SettingsCard>
          ) : null}

          {actionError ? (
            <p
              className="rounded-xl bg-[var(--app-status-danger-surface)] px-4 py-3 text-xs text-app-danger"
              data-testid="cli-tools-action-error"
              role="alert"
            >
              {actionError}
            </p>
          ) : null}

          {/* Curated tool groups */}
          {groupedTools.length === 0 ? (
            <SettingsCard divided={false}>
              <div
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
                data-testid="cli-tools-empty-filter"
              >
                <p className="text-xs text-muted-foreground">
                  {t(m.noMatchingTools)}
                </p>
                <Button
                  onClick={() => {
                    setSearchQuery("");
                    setManualFilter("all");
                  }}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.resetFilterAction)}
                </Button>
              </div>
            </SettingsCard>
          ) : (
            groupedTools.map((group) => (
              <SettingsSection
                data-testid={`cli-tools-group-${group.category}`}
                key={group.category}
                title={categoryHeading(group.category, t)}
              >
                <SettingsCard>
                  {group.tools.map((tool) => {
                    const hasLiveServerJob = Boolean(
                      tool.active_job_id &&
                      !cancelledServerJobIds.has(tool.active_job_id) &&
                      !(
                        jobSnapshot &&
                        jobSnapshot.job_id === tool.active_job_id &&
                        isTerminalCliToolJobStatus(jobSnapshot.status)
                      ),
                    );
                    const isActiveForTool =
                      runningToolId === tool.id || hasLiveServerJob;
                    return (
                      <CliToolsRow
                        airgapEnabled={airgapEnabled}
                        herdrOnline={herdrOnline}
                        isActiveJob={isActiveForTool}
                        isEngineeringMode={isEngineeringMode}
                        key={tool.id}
                        launchingTerminal={launchingTerminalToolId === tool.id}
                        onCancelJob={(entry) =>
                          void handleCancelActiveJob(
                            entry.active_job_id ??
                              (activeJob?.toolId === entry.id
                                ? activeJob.jobId
                                : undefined),
                          )
                        }
                        onRecheck={() => void handleManualRefresh()}
                        onRequestUninstall={(entry) =>
                          setPendingUninstall({
                            computerId,
                            connectionGen,
                            tenantId,
                            tool: entry,
                          })
                        }
                        onSelectInstaller={(id, pref) =>
                          setInstallerPrefs((prev) => ({
                            ...prev,
                            [id]: pref,
                          }))
                        }
                        onSignInInTerminal={(entry, cmd) =>
                          void handleSignInInTerminal(entry, cmd)
                        }
                        onStartJob={(entry, action, installer) =>
                          void handleStartJob(entry, action, installer)
                        }
                        onViewLog={handleViewLog}
                        selectedInstaller={installerPrefs[tool.id] ?? "auto"}
                        startingAction={
                          startingTool?.toolId === tool.id
                            ? startingTool.action
                            : null
                        }
                        tool={tool}
                      />
                    );
                  })}
                </SettingsCard>
              </SettingsSection>
            ))
          )}

          {/* Optional Companion all-cli Accelerator (Engineering mode only) */}
          {isEngineeringMode && companionTool ? (
            <SettingsSection
              data-testid="cli-tools-companion-section"
              description={t(m.companionSectionDescription)}
              title={t(m.companionSectionTitle)}
            >
              <SettingsCard>
                <CliToolsRow
                  airgapEnabled={airgapEnabled}
                  herdrOnline={herdrOnline}
                  isActiveJob={
                    runningToolId === companionTool.id ||
                    Boolean(
                      companionTool.active_job_id &&
                      !cancelledServerJobIds.has(companionTool.active_job_id) &&
                      !(
                        jobSnapshot &&
                        jobSnapshot.job_id === companionTool.active_job_id &&
                        isTerminalCliToolJobStatus(jobSnapshot.status)
                      ),
                    )
                  }
                  isEngineeringMode={isEngineeringMode}
                  launchingTerminal={
                    launchingTerminalToolId === companionTool.id
                  }
                  onCancelJob={(entry) =>
                    void handleCancelActiveJob(
                      entry.active_job_id ??
                        (activeJob?.toolId === entry.id
                          ? activeJob.jobId
                          : undefined),
                    )
                  }
                  onRecheck={() => void handleManualRefresh()}
                  onRequestUninstall={(entry) =>
                    setPendingUninstall({
                      computerId,
                      connectionGen,
                      tenantId,
                      tool: entry,
                    })
                  }
                  onSelectInstaller={(id, pref) =>
                    setInstallerPrefs((prev) => ({ ...prev, [id]: pref }))
                  }
                  onSignInInTerminal={(entry, cmd) =>
                    void handleSignInInTerminal(entry, cmd)
                  }
                  onStartJob={(entry, action, installer) =>
                    void handleStartJob(entry, action, installer)
                  }
                  onViewLog={handleViewLog}
                  selectedInstaller={installerPrefs[companionTool.id] ?? "auto"}
                  startingAction={
                    startingTool?.toolId === companionTool.id
                      ? startingTool.action
                      : null
                  }
                  tool={companionTool}
                />
              </SettingsCard>
            </SettingsSection>
          ) : null}

          {/* Restrained bottom redirect for the 9 excluded AI coding harnesses */}
          <SettingsCard divided={false}>
            <SettingRow
              data-testid="cli-tools-harnesses-redirect"
              description={t(m.harnessesRedirectDescription)}
              label={t(m.harnessesRedirectTitle)}
              leading={
                <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                  <Icon icon={ComputerTerminal01Icon} size={16} />
                </span>
              }
            >
              <Link
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={computersHref}
              >
                <span>{t(m.harnessesRedirectAction)}</span>
                <Icon icon={ArrowRight01Icon} size={13} />
              </Link>
            </SettingRow>
          </SettingsCard>
        </>
      )}

      {/* Install / Upgrade / Uninstall log drawer */}
      {activeJob &&
      activeJob.open &&
      activeJob.connectionGen === connectionGen ? (
        <CliToolsLogDrawer
          action={
            jobSnapshot && jobSnapshot.job_id === activeJob.jobId
              ? jobSnapshot.action
              : activeJob.action
          }
          cancelError={cancelError}
          cancelling={cancellingJobId === activeJob.jobId}
          commandPreview={activeJob.commandPreview}
          job={
            jobSnapshot && jobSnapshot.job_id === activeJob.jobId
              ? jobSnapshot
              : null
          }
          onCancel={() => void handleCancelActiveJob(activeJob.jobId)}
          onClose={() =>
            setActiveJob((prev) => (prev ? { ...prev, open: false } : null))
          }
          startedAtMs={activeJob.startedAtMs}
          toolName={activeJob.toolName}
        />
      ) : null}

      {/* Mandatory two-step uninstall confirmation modal */}
      {pendingUninstall && pendingUninstall.connectionGen === connectionGen ? (
        <ConfirmDialog
          cancelLabel={t(m.uninstallCancelling)}
          confirmDisabled={airgapEnabled || Boolean(startingTool)}
          confirmLabel={t(m.uninstallConfirmAction)}
          confirmTone="danger"
          description={t(m.uninstallConfirmDescription, {
            name: pendingUninstall.tool.display_name,
          })}
          onCancel={() => setPendingUninstall(null)}
          onConfirm={() => {
            const target = pendingUninstall.tool;
            void handleStartJob(target, "uninstall");
          }}
          pending={
            startingTool?.toolId === pendingUninstall.tool.id &&
            startingTool.action === "uninstall"
          }
          title={t(m.uninstallConfirmTitle, {
            name: pendingUninstall.tool.display_name,
          })}
          voiceRisk="never"
        />
      ) : null}

      {/* Lazy LingerX Terminal workbench for interactive sign-in */}
      {terminalDialog &&
      terminalDialog.connectionGen === connectionGen &&
      herdrClient ? (
        <Suspense fallback={null}>
          <LazyHerdrCoreComputerDialog
            client={herdrClient}
            computerId={terminalDialog.computerId}
            computerName={terminalDialog.computerName}
            initialAddress={terminalDialog.initialAddress}
            isDesktopLocalComputer={isDesktopLocalComputer}
            onClose={() => setTerminalDialog(null)}
            teamHubApi={client.api}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </ToolPanelShell>
  );
}
