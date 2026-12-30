import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { sameLocalPiModel } from "@linger/service-kit/local-pi-model";
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useBlocker, useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import { ComputeMeshSection } from "@/features/local-computer/compute-mesh-section";
import { relativeTime } from "@/features/local-computer/computer-relative-time";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  anotherMeQueryOptions,
  teamHubIdentityQueryOptions,
  tenantAgentAvailabilityQueryKey,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryKey,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { parseModelsHubTab } from "@/features/settings/models-hub-lingerx/models-hub-tab";
import {
  SettingsPage,
  SettingsPageBody,
  SettingsPageHeader,
  SettingsSection,
  settingsCardClassName,
  settingsSurfaceClassName,
} from "@/features/settings/settings-ui";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { RichMessage, useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ComputerPicker, type ComputerPickerOption } from "./computer-picker";
import {
  readLastModelsComputer,
  writeLastModelsComputer,
} from "./last-models-computer";
import {
  type AssignableLocalModelAgent,
  assignableLocalModelAgents,
  buildLocalModelRuntimeUpdate,
  isAgentUsingModel,
  usedByAgentNames,
} from "./local-model-agents";
import {
  dismissFeaturedSpotlight,
  FeaturedModelSpotlight,
  isFeaturedSpotlightDismissed,
} from "./featured-model-spotlight";
import { AdvancedDialog, type VariantRowControls } from "./local-model-details";
import { buildPageStorageSegments } from "./hardware-budget-bar";
import {
  LiveHardwareBudgetBar,
  LocalModelsHeaderUtilities,
} from "./hub-search-drawer";
import { LocalAiTopologyPanel } from "./local-ai-topology-panel";
import { ModelsLoadingSkeleton } from "./local-models-skeleton";
import { ModelRow } from "./local-model-row";
import { matchStaticMetricsForModel } from "./local-model-performance";
import {
  localModelsStaticMetricsQueryOptions,
  refreshLocalModelsStaticMetrics,
} from "./local-models-static-metrics-queries";
import { StorageFootprintBar } from "./viz";
import { hasUnifiedMultimodalHost } from "./multimodal-budget";
import { MultimodalBudgetSection } from "./multimodal-budget-section";
import { HardwareAccelCard } from "./multi-angle/hardware-accel-card";
import { localHardwareAccelQueryOptions } from "./multi-angle/hardware-accel-queries";
import {
  type LocalModelAngle,
  type LocalModelAngleCounts,
  ModelAngleTabs,
} from "./multi-angle/model-angle-tabs";
import {
  ChatVisionEmptyState,
  ChatVisionFilterBar,
  CustomModelsAnglePanel,
  MultiAngleMultimodalPanel,
  OcrAnglePanel,
  useVoiceModelCounts,
  VoiceModelsOverviewCard,
  VoiceModelsUnifiedSection,
} from "./multi-angle/multi-angle-sections";
import { VadStatusCard } from "./multi-angle/vad-status-card";
import { useAutoDownloadSource } from "./use-auto-download-source";
import {
  MakeRoomDialog,
  RemoveModelDialog,
  UnloadModelDialog,
} from "./local-model-dialogs";
import {
  UpdateDriverDialog,
  type DriverUpdateReason,
} from "./local-model-driver-dialog";
import { UpgradeEngineDialog } from "./local-model-engine-upgrade";
import { useDesktopDriverUpdate } from "./desktop-driver-update";
import {
  useLocalModelAction,
  type AcceptedLocalModelAction,
  type LocalModelActionFailure,
  type LocalModelPendingSwitch,
} from "./use-local-model-action";
import { useLocalModelHandoff } from "./use-local-model-handoff";
import { prewarmDesktopPi } from "./desktop-pi-prewarm";
import {
  actionErrorCopy,
  debugBannerCopy,
  hostBlockerCopy,
  libraryUnavailableCopy,
  loadNoRoomRefusalCopy,
  memoryInsufficientRefusalCopy,
  modelSourceReadErrorCopy,
  modelSourceRuntimeLabels,
} from "./local-models-copy";
import {
  independentKitModel,
  runtimeModelLabel,
} from "@/features/rooms/members/runtime-model-label";
import { formatSubscriptionNotice } from "./subscription-notice";
import { localModelsMessages as m } from "./local-models.messages";
import {
  actOnLocalComputerMultimodal,
  invalidateOfflineComputer,
  localModelsQueryKey,
  localModelsQueryOptions,
  localModelsRefreshMutationKey,
  localMultimodalActionMutationKey,
  localMultimodalStatusQueryKey,
  localMultimodalStatusQueryOptions,
  normalizeMultimodalStatus,
  refreshLocalComputerModels,
  type LocalModelAction,
  type LocalModelActionInput,
  type LocalModelsRefreshAccepted,
  type LocalModelsView,
  type LocalMultimodalActionRequest,
} from "./local-models-queries";
import {
  blockedReason,
  buildModelGroups,
  diskStorageSummary,
  downloadStopped,
  formatGigabytes,
  hostBlocker,
  joinList,
  loadCheck,
  modelBaseName,
  modelEntries,
  poolFreeBytes,
  poolOf,
  requiredLoadBytes,
  type ModelCardGroup,
  type ModelEntry,
  type ModelStatus,
} from "./local-models-rules";
import { type ByokDraftState, isByokDraftDirty } from "./byok-endpoint";
import { ByokPanel } from "./byok-panel";
import { ModelReusePanel } from "./locmodel-ux-lingerx/model-reuse-panel";
import {
  activeSourceLabel,
  ModelSourceTabs,
  type ModelsPageTab,
  useModelSourceSwitch,
} from "./model-source-panel";
import {
  resolveSubscriptionStatus,
  SubscriptionPanel,
} from "./subscription-panel";
import {
  getTakenOverRuntimes,
  isMagpieActive,
  localGatewayQueryKey,
  localGatewayQueryOptions,
  shouldPromoteMagpieBanner,
} from "./local-gateway-queries";
import {
  MagpieGatewayCard,
  MagpieSubscriptionEntry,
} from "./magpie-gateway-card";
import { magpieGatewayMessages } from "./magpie-gateway.messages";
import {
  modelSourceQueryKey,
  modelSourceQueryOptions,
  type ModelSourceStatus,
  type ModelSourceView,
} from "./model-source-queries";
import { EngineLogsPanel } from "./locmodel-ux-lingerx/engine-logs-panel";
import { localModelsUxMessages as ux } from "./locmodel-ux-lingerx/local-models-ux.messages";
import {
  AllModelsQuickFilterBar,
  filterGroupVariants,
  FitsComputerEmptyState,
  FitsComputerFilterChip,
  isEntryMatchingFilters,
  isGroupMatchingFilters,
  pruneSelectedVariantsByGroup,
  readPersistedFitsOnly,
  resolveActiveVariantResolution,
  writePersistedFitsOnly,
} from "./locmodel-ux-lingerx/model-library-filters";
import { ResetDefaultsActionButton } from "./locmodel-ux-lingerx/reset-defaults-action";

const offlinePollIntervalMs = 5_000;

function setupAction(view?: LocalModelsView) {
  if (view?.reason?.code === "TOOL_INACTIVE") return m.libraryEnable;
  if (view?.reason?.code === "TOOL_NOT_INSTALLED") return m.librarySetup;
}

function isModelSourceOffline(
  data: ModelSourceView | undefined,
  error: Error | null,
) {
  return (
    data?.online === false ||
    (error instanceof TeamHubError && error.code === "LOCAL_COMPUTER_OFFLINE")
  );
}

type Dialog =
  | { kind: "advanced" }
  | { kind: "makeRoom"; modelId: string; switchSource?: boolean }
  | { kind: "remove"; modelId: string }
  | { kind: "unload"; modelId: string }
  | { kind: "updateDriver"; modelId?: string; reason: DriverUpdateReason }
  | {
      busyAgents?: string[];
      busyCode?: "AGENT_HAS_ACTIVE_RUNS" | "MODEL_BUSY";
      kind: "upgradeEngine";
      modelId: string;
    };

/**
 * The model states each confirmed action applies to, as the row offers it. A
 * stopped download is failed too but offers none of them.
 */
const actionStatuses: Record<"load" | "remove" | "unload", ModelStatus[]> = {
  load: ["idle", "failed"],
  remove: ["loaded", "idle", "failed"],
  unload: ["loaded"],
};

function computersPath(tenantId: string) {
  return `/t/${tenantId}/settings/computers`;
}

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

/**
 * Where one Computer's Agents get their model, chosen by `?computer=`, and
 * its local model library. Without it the desktop app opens its own Computer
 * and a browser the first one.
 */
function parseModelsTab(raw: string | null): ModelsPageTab | undefined {
  if (
    raw === "local" ||
    raw === "self_hosted" ||
    raw === "subscription" ||
    raw === "byok"
  ) {
    return raw;
  }
  return undefined;
}

export function ModelsPage({
  initialComputer,
  initialTab,
}: { initialComputer?: string; initialTab?: ModelsPageTab } = {}) {
  const [inlineComputer, setInlineComputer] = useState(initialComputer);
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
  const desktop = useDesktopComputer();
  const [searchParams, setSearchParams] = useSearchParams();
  const computers = Array.isArray(inventory?.items) ? inventory.items : [];
  const linkedId = inlineComputer ?? searchParams.get("computer");
  const requestedTab = initialTab ?? parseModelsTab(searchParams.get("tab"));
  const linkedOwned = linkedId
    ? computers.find((item) => item.computer_id === linkedId)
    : undefined;
  const savedId = readLastModelsComputer(tenantId);
  const savedOwned = savedId
    ? computers.find((item) => item.computer_id === savedId)
    : undefined;
  const desktopOwned = desktop?.status?.computerId
    ? computers.find((item) => item.computer_id === desktop.status?.computerId)
    : undefined;
  const defaultComputer =
    computers.find((item) => item.status === "online") ?? computers[0];
  // A linked Computer the viewer does not own may be another member's: the
  // library API, not the owned inventory, decides whether they may read it.
  const sharedId = linkedId && !linkedOwned ? linkedId : undefined;
  const computer = sharedId
    ? undefined
    : (linkedOwned ?? savedOwned ?? desktopOwned ?? defaultComputer);

  useEffect(() => {
    if (!inlineComputer && linkedOwned) {
      writeLastModelsComputer(tenantId, linkedOwned.computer_id);
    }
  }, [inlineComputer, linkedOwned, tenantId]);

  function select(computerId: string) {
    if (inlineComputer) return setInlineComputer(computerId);
    if (computers.some((item) => item.computer_id === computerId)) {
      writeLastModelsComputer(tenantId, computerId);
    }
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("computer", computerId);
        return next;
      },
      { replace: true },
    );
  }

  return (
    // Keeps its content's height so the Settings viewport scrolls it instead
    // of squeezing the cards inside.
    <SettingsPage>
      {sharedId ? (
        <ComputerModels
          computerId={sharedId}
          defaultComputerName={defaultComputer?.display_name}
          key={`${tenantId}:${sharedId}`}
          onOpenDefaultComputer={
            defaultComputer
              ? () => select(defaultComputer.computer_id)
              : undefined
          }
          onSelectComputer={select}
          ownedComputers={computers}
          requestedTab={requestedTab}
          tenantId={tenantId}
        />
      ) : computer ? (
        <ComputerModels
          computer={computer}
          computerId={computer.computer_id}
          displayName={computer.display_name}
          isLocalDesktop={Boolean(
            desktop?.status?.computerId &&
            desktop.status.computerId === computer.computer_id,
          )}
          key={`${tenantId}:${computer.computer_id}`}
          onSelectComputer={select}
          ownedComputers={computers}
          requestedTab={requestedTab}
          tenantId={tenantId}
        />
      ) : (
        <>
          <SettingsPageHeader title={t(m.title)} />
          <EmptyState title={t(m.noComputersTitle)}>
            <RichMessage
              message={m.noComputersBody}
              tags={{
                link: (text) => (
                  <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
                ),
              }}
            />
          </EmptyState>
        </>
      )}
    </SettingsPage>
  );
}

function EmptyModelMark() {
  return (
    <svg
      aria-hidden
      className="size-6 shrink-0"
      fill="none"
      viewBox="0 0 24 24"
    >
      <path
        d="M12 4 19.5 8.25 12 12.5 4.5 8.25 12 4Z"
        fill="currentColor"
        fillOpacity={0.09}
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth={1.5}
      />
      <path
        d="M4.5 12.25 12 16.5l7.5-4.25M4.5 16 12 20.25 19.5 16"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity={0.72}
        strokeWidth={1.4}
      />
    </svg>
  );
}

function EmptyState({
  action,
  children,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  title: string;
}) {
  return (
    <section
      aria-label={title}
      className={cn(
        settingsSurfaceClassName,
        "mt-6 flex flex-col items-center px-6 py-14 text-center",
      )}
    >
      <span className="flex size-12 items-center justify-center rounded-xl bg-muted/65 text-foreground/65">
        <EmptyModelMark />
      </span>
      <h2 className="mt-4 text-base font-medium text-foreground">{title}</h2>
      <p className="mt-1.5 max-w-md text-sm text-muted-foreground">
        {children}
      </p>
      {action}
    </section>
  );
}

/** The link to Settings › Computers inside a sentence. */
function ComputersLink({
  children,
  className,
  tenantId,
}: {
  children: ReactNode;
  className?: string;
  tenantId: string;
}) {
  return (
    <Link
      className={cn(
        "font-medium text-app-link underline-offset-2 hover:underline",
        className,
      )}
      to={computersPath(tenantId)}
    >
      {children}
    </Link>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div
      className="mt-4 flex items-start gap-2.5 rounded-2xl bg-muted/45 px-4 py-3 text-sm text-muted-foreground"
      role="status"
    >
      <Icon
        className="mt-0.5 shrink-0 text-muted-foreground"
        icon={InformationCircleIcon}
        size={15}
      />
      <p className="min-w-0 flex-1">{children}</p>
    </div>
  );
}

function ComputerModels({
  computer,
  computerId,
  defaultComputerName,
  displayName,
  isLocalDesktop = false,
  onOpenDefaultComputer,
  onSelectComputer,
  ownedComputers,
  requestedTab,
  tenantId,
}: {
  computer?: InventoryComputer;
  computerId: string;
  defaultComputerName?: string;
  /** Absent for a Computer outside the viewer's own inventory. */
  displayName?: string;
  isLocalDesktop?: boolean;
  onOpenDefaultComputer?: () => void;
  onSelectComputer: (computerId: string) => void;
  ownedComputers: readonly InventoryComputer[];
  requestedTab?: ModelsPageTab;
  tenantId: string;
}) {
  const t = useT();
  const showModelEngineering =
    resolveLayoutPolicyFromContext(
      useInterfaceMode(),
    ).showModelEngineeringTelemetry;
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  // Only the owner switches sources, and only their own Computers carry a
  // display name here.
  const hasOwnedSource = displayName !== undefined;
  const moveViewer = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: false,
    select: (identity) => identity.account.id,
  });
  const source = useQuery({
    ...modelSourceQueryOptions(client, tenantId, computerId),
    enabled: hasOwnedSource,
    refetchInterval: (state) =>
      isModelSourceOffline(state.state.data, state.state.error)
        ? offlinePollIntervalMs
        : false,
  });
  const localGateway = useQuery({
    ...localGatewayQueryOptions(client, tenantId, computerId),
    enabled: hasOwnedSource,
  });
  const sourceOffline = isModelSourceOffline(source.data, source.error);
  const query = useQuery({
    ...localModelsQueryOptions(client, tenantId, computerId),
    refetchInterval: (state) =>
      state.state.data?.computer?.status === "offline" || sourceOffline
        ? offlinePollIntervalMs
        : false,
  });
  const view = query.data;
  const viewComputer = view?.computer;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [logsPanelOpen, setLogsPanelOpen] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const reportedOffline = viewComputer
    ? viewComputer.status === "offline"
    : computer?.status === "offline";
  const offline = reportedOffline || sourceOffline;
  const [wasOffline, setWasOffline] = useState(offline);
  if (wasOffline !== offline) {
    setWasOffline(offline);
    if (!offline) {
      setRefreshError(null);
    }
  }
  const previousInventoryStatusRef = useRef(computer?.status);
  useEffect(() => {
    const nextStatus = computer?.status;
    if (
      previousInventoryStatusRef.current !== undefined &&
      nextStatus !== undefined &&
      previousInventoryStatusRef.current !== nextStatus
    ) {
      void queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
      if (hasOwnedSource) {
        void queryClient.invalidateQueries({
          queryKey: modelSourceQueryKey(tenantId, computerId),
        });
        void queryClient.invalidateQueries({
          queryKey: localGatewayQueryKey(tenantId, computerId),
        });
      }
    }
    previousInventoryStatusRef.current = nextStatus;
  }, [computer?.status, computerId, hasOwnedSource, queryClient, tenantId]);
  const onlineRefetchTriggeredRef = useRef(false);
  useEffect(() => {
    if (
      hasOwnedSource &&
      !reportedOffline &&
      sourceOffline &&
      !source.isFetching &&
      !onlineRefetchTriggeredRef.current
    ) {
      onlineRefetchTriggeredRef.current = true;
      void queryClient.invalidateQueries({
        queryKey: modelSourceQueryKey(tenantId, computerId),
      });
      return;
    }
    if ((!sourceOffline && source.data?.online) || reportedOffline) {
      onlineRefetchTriggeredRef.current = false;
    }
  }, [
    computerId,
    hasOwnedSource,
    queryClient,
    reportedOffline,
    source.data?.online,
    source.isFetching,
    sourceOffline,
    tenantId,
  ]);
  const targetKey = `${tenantId}:${computerId}`;
  const [lastKnownStatusState, setLastKnownStatusState] = useState<{
    key: string;
    status: ModelSourceStatus;
  } | null>(null);
  if (
    source.data?.status &&
    (lastKnownStatusState?.key !== targetKey ||
      lastKnownStatusState.status !== source.data.status)
  ) {
    setLastKnownStatusState({ key: targetKey, status: source.data.status });
  }
  const lastKnownStatus =
    lastKnownStatusState?.key === targetKey
      ? lastKnownStatusState.status
      : undefined;
  // Keep the last confirmed model source visible while a Computer drops
  // offline mid-session so Subscription/BYOK views disable in place instead of
  // bouncing back to Local models.
  const rawStatus =
    source.data?.status ?? (offline ? lastKnownStatus : undefined);
  const resolvedSubscription = rawStatus
    ? resolveSubscriptionStatus(rawStatus, computer)
    : undefined;
  const status = resolvedSubscription?.status;
  const modelSourceUnavailable =
    hasOwnedSource && !offline && source.isSuccess && !status;
  const [tab, setTab] = useState<ModelsPageTab | null>(null);
  const [lastRequestedTab, setLastRequestedTab] = useState(requestedTab);
  if (lastRequestedTab !== requestedTab) {
    setLastRequestedTab(requestedTab);
    setTab(null);
  }
  const [byokVisited, setByokVisited] = useState(false);
  const [gatewayRestored, setGatewayRestored] = useState(false);
  const activeTab: ModelsPageTab | undefined = status?.self_hosted?.active
    ? "self_hosted"
    : status?.mode;
  const supportsHosted = Boolean(status?.self_hosted && status.direct_pi);
  const effectiveTab = tab === "self_hosted" && !supportsHosted ? null : tab;
  const effectiveRequestedTab =
    requestedTab === "self_hosted" && !supportsHosted
      ? undefined
      : requestedTab;
  const shownTab: ModelsPageTab =
    effectiveTab ??
    effectiveRequestedTab ??
    (activeTab === "byok" ||
    activeTab === "self_hosted" ||
    activeTab === "subscription"
      ? activeTab
      : "local");
  const hosted = shownTab === "self_hosted";
  const piPrewarmedRef = useRef(false);
  const triggerPiPrewarm = useCallback(
    (reason: "byok" | "local") => {
      if (piPrewarmedRef.current || !isLocalDesktop) return;
      piPrewarmedRef.current = true;
      prewarmDesktopPi(reason);
    },
    [isLocalDesktop],
  );
  // Prewarm automatically only when the Computer is already on a Pi-backed
  // source or the user explicitly opened BYOK; Subscription users visiting
  // Settings › Models stay untouched until they act.
  const piIntentReason: "byok" | "local" | null =
    hosted ||
    (shownTab === "byok" && (tab === "byok" || status?.mode === "byok"))
      ? "byok"
      : shownTab === "local" && status?.mode === "local"
        ? "local"
        : null;
  useEffect(() => {
    if (piIntentReason !== null) {
      triggerPiPrewarm(piIntentReason);
    }
  }, [piIntentReason, triggerPiPrewarm]);
  const computerName =
    displayName ?? view?.computer?.display_name ?? t(m.thisComputer);
  const gatewayView = localGateway.data;
  const gatewaySupported = Boolean(
    hasOwnedSource &&
    gatewayView &&
    gatewayView.supported !== false &&
    (gatewayView.status || !gatewayView.online),
  );
  const magpieActive = Boolean(hasOwnedSource && isMagpieActive(gatewayView));
  const magpieTakenOverRuntimes = useMemo(
    () =>
      magpieActive
        ? getTakenOverRuntimes(gatewayView?.status)
        : new Set<string>(),
    [gatewayView?.status, magpieActive],
  );
  const magpieReadyNotActive = Boolean(
    hasOwnedSource &&
    !magpieActive &&
    gatewayView?.supported !== false &&
    gatewayView?.status?.probe?.ready,
  );
  const { feedback, switcher: sourceSwitcher } = useModelSourceSwitch({
    computerId,
    computerName,
    currentStatus: status,
    magpieActive,
    magpieTakenOverRuntimes,
    offline,
    tenantId,
  });
  const handoff = useLocalModelHandoff(
    tenantId,
    computerId,
    view,
    offline,
    sourceSwitcher,
    () => triggerPiPrewarm("local"),
  );
  const { switcher } = handoff;
  const switching = switcher.pending !== undefined;
  // Preserve BYOK and Self-hosted edits separately across tab switches on this
  // Computer, resetting automatically after a successful save or mode switch.
  // Never share an unsaved key across the two endpoint forms.
  const byokDraftKey = status
    ? [status.mode, switcher.saveRevision].join(":")
    : "";
  const [drafts, setDrafts] = useState<{
    key: string;
    byok?: ByokDraftState;
    self_hosted?: ByokDraftState;
  }>();
  const current = drafts?.key === byokDraftKey ? drafts : undefined;
  const hasUnsavedByokChanges = Boolean(
    status &&
    ((current?.byok && isByokDraftDirty(current.byok, status)) ||
      (current?.self_hosted &&
        isByokDraftDirty(current.self_hosted, status, true))),
  );
  const [pendingComputerAction, setPendingComputerAction] = useState<
    (() => void) | null
  >(null);
  const allowNavigationRef = useRef(false);
  const guardComputerSwitch = useCallback(
    (action: () => void) => {
      if (hasUnsavedByokChanges && !switching) {
        setPendingComputerAction(() => action);
        return;
      }
      allowNavigationRef.current = true;
      action();
    },
    [hasUnsavedByokChanges, switching],
  );
  useEffect(() => {
    if (!hasUnsavedByokChanges || switching) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasUnsavedByokChanges, switching]);
  const byokNavigationBlocker = useBlocker(
    ({ currentLocation, nextLocation }) => {
      if (allowNavigationRef.current) {
        allowNavigationRef.current = false;
        return false;
      }
      if (!hasUnsavedByokChanges || switching) return false;
      if (nextLocation.pathname === "/login") return false;
      if (currentLocation.pathname !== nextLocation.pathname) return true;
      const currentSearch = new URLSearchParams(currentLocation.search);
      const nextSearch = new URLSearchParams(nextLocation.search);
      if (currentSearch.get("computer") !== nextSearch.get("computer")) {
        return true;
      }
      return (
        parseModelsHubTab(currentSearch.get("tab")) !==
        parseModelsHubTab(nextSearch.get("tab"))
      );
    },
  );
  const refresh = useMutation<
    LocalModelsRefreshAccepted,
    Error,
    { automatic?: boolean; reconnected?: boolean; setupAt?: string } | undefined
  >({
    mutationFn: () => refreshLocalComputerModels(client, tenantId, computerId),
    mutationKey: localModelsRefreshMutationKey(tenantId, computerId),
    onError: (error, options) => {
      const code =
        error instanceof TeamHubError ? error.code : "REFRESH_FAILED";
      if (!options?.automatic) {
        setRefreshError(code);
      }
      if (code === "LOCAL_COMPUTER_OFFLINE") {
        return invalidateOfflineComputer(queryClient, tenantId, computerId);
      }
      return undefined;
    },
    onMutate: () => setRefreshError(null),
    onSettled: (_data, error) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        return undefined;
      }
      return queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
    },
    onSuccess: (_data, options) => {
      if (!options?.automatic) {
        void refreshLocalModelsStaticMetrics(queryClient, tenantId, computerId);
      }
      if (options?.reconnected && hasOwnedSource) {
        void queryClient.invalidateQueries({
          queryKey: modelSourceQueryKey(tenantId, computerId),
        });
      }
    },
  });
  const { mutate: triggerRefresh } = refresh;
  function recheckMemory() {
    if (refresh.isPending) return;
    triggerRefresh(
      view && setupAction(view) ? { setupAt: view.observed_at } : undefined,
    );
  }
  // Setup is acknowledged before download. Keep the action busy until the
  // Computer reports a new snapshot, even if an immediate refetch is stale.
  const settingUp =
    refresh.isSuccess &&
    refresh.variables?.setupAt !== undefined &&
    refresh.variables.setupAt === view?.observed_at &&
    Boolean(setupAction(view)) &&
    !offline;
  const canRecheck = Boolean(
    view?.available && view.viewer_is_owner && !offline && !hosted,
  );
  useAutoDownloadSource({
    computerId,
    enabled: canRecheck,
    tenantId,
  });
  const autoRefreshRef = useRef({
    computerId,
    didMountRefresh: false,
    wasOffline: false,
  });
  useEffect(() => {
    if (autoRefreshRef.current.computerId !== computerId) {
      autoRefreshRef.current = {
        computerId,
        didMountRefresh: false,
        wasOffline: false,
      };
    }
    if (offline) {
      autoRefreshRef.current.wasOffline = true;
      return;
    }
    if (!canRecheck || (hasOwnedSource && source.isPending)) return;
    if (
      autoRefreshRef.current.didMountRefresh &&
      !autoRefreshRef.current.wasOffline
    ) {
      return;
    }
    const reconnected = autoRefreshRef.current.wasOffline;
    autoRefreshRef.current.didMountRefresh = true;
    autoRefreshRef.current.wasOffline = false;
    triggerRefresh({ automatic: true, reconnected });
  }, [
    canRecheck,
    computerId,
    hasOwnedSource,
    offline,
    source.isPending,
    triggerRefresh,
  ]);
  const blocker = view?.available ? hostBlocker(view) : null;
  const queryErrorCode =
    query.error instanceof TeamHubError ? query.error.code : undefined;
  const showComputerPicker =
    displayName !== undefined
      ? ownedComputers.length > 1
      : Boolean(view && ownedComputers.length > 0);
  const computerPickerOptions: ComputerPickerOption[] = [
    ...(displayName === undefined && view?.computer
      ? [
          {
            computerId,
            displayName: view.computer.display_name,
            online: view.computer.status === "online",
          },
        ]
      : []),
    ...ownedComputers.map((item) => ({
      computerId: item.computer_id,
      displayName: item.display_name,
      online: item.status === "online",
    })),
  ];
  const computerPicker = showComputerPicker ? (
    <ComputerPicker
      disabled={switching}
      onSelect={(nextComputerId) => {
        if (nextComputerId === computerId) return;
        guardComputerSwitch(() => onSelectComputer(nextComputerId));
      }}
      options={computerPickerOptions}
      value={computerId}
    />
  ) : null;

  function changeTab(next: ModelsPageTab) {
    if (shownTab === "byok" || next === "byok") setByokVisited(true);
    setTab(next);
    setRefreshError(null);
    setGatewayRestored(false);
    switcher.clearFeedback();
    if (next === "local") {
      void queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
    }
  }

  const showHeaderUtilities =
    showModelEngineering && Boolean(view?.available) && shownTab === "local";
  const showTabsSkeleton =
    !status && hasOwnedSource && !offline && source.isPending;
  const promoteGatewayBanner = Boolean(
    hasOwnedSource && shouldPromoteMagpieBanner(gatewayView),
  );
  const showByokGatewayOnboarding = Boolean(
    gatewaySupported && !promoteGatewayBanner,
  );
  const showByokTab = Boolean(
    !magpieActive ||
    shownTab === "byok" ||
    requestedTab === "byok" ||
    status?.mode === "byok" ||
    status?.byok?.configured ||
    hasUnsavedByokChanges,
  );
  const magpieTakenOverRuntimeLabels = Array.from(magpieTakenOverRuntimes)
    .map((runtime) =>
      Object.hasOwn(modelSourceRuntimeLabels, runtime)
        ? modelSourceRuntimeLabels[
            runtime as keyof typeof modelSourceRuntimeLabels
          ]
        : runtime,
    )
    .filter(Boolean);

  const unsavedDialogOpen =
    byokNavigationBlocker.state === "blocked" || pendingComputerAction !== null;

  function cancelUnsavedNavigation() {
    if (pendingComputerAction) {
      setPendingComputerAction(null);
    }
    if (byokNavigationBlocker.state === "blocked") {
      byokNavigationBlocker.reset();
    }
  }

  function confirmUnsavedNavigation() {
    if (pendingComputerAction) {
      const action = pendingComputerAction;
      setPendingComputerAction(null);
      allowNavigationRef.current = true;
      action();
      return;
    }
    if (byokNavigationBlocker.state === "blocked") {
      byokNavigationBlocker.proceed();
    }
  }

  return (
    <>
      {unsavedDialogOpen ? (
        <ModalDialog
          description={t(m.byokDiscardUnsavedDescription)}
          footer={
            <>
              <Button
                onClick={cancelUnsavedNavigation}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                onClick={confirmUnsavedNavigation}
                size="compact"
                tone="danger"
              >
                {t(m.byokDiscardChanges)}
              </Button>
            </>
          }
          onClose={cancelUnsavedNavigation}
          size="sm"
          title={t(m.byokDiscardUnsavedTitle)}
        >
          {null}
        </ModalDialog>
      ) : null}
      <SettingsPageHeader
        actions={
          computerPicker || showHeaderUtilities ? (
            <>
              {computerPicker}
              {showHeaderUtilities ? (
                <LocalModelsHeaderUtilities
                  canRecheck={canRecheck}
                  client={client}
                  computerId={computerId}
                  logsOpen={logsPanelOpen}
                  onOpenDetails={() => setDialog({ kind: "advanced" })}
                  onRecheck={recheckMemory}
                  onToggleLogs={() => setLogsPanelOpen((prev) => !prev)}
                  rechecking={refresh.isPending}
                  tenantId={tenantId}
                />
              ) : null}
            </>
          ) : null
        }
        title={t(m.title)}
      />

      <SettingsPageBody
        tabs={
          status || showTabsSkeleton ? (
            <div
              className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2"
              data-models-toolbar=""
            >
              <div className="flex min-h-8.5 items-center">
                {status ? (
                  <ModelSourceTabs
                    active={activeTab}
                    activeSummary={
                      resolvedSubscription?.activeRuntimeReady
                        ? activeSourceLabel(status, t, {
                            magpieActive,
                            magpieTakenOverRuntimes,
                          })
                        : undefined
                    }
                    computerId={computerId}
                    hosted={supportsHosted}
                    isLocalDesktop={isLocalDesktop}
                    magpieActive={magpieActive}
                    moveDetailsScope={{
                      id: JSON.stringify([
                        tenantId,
                        moveViewer.data,
                        status.mode,
                        shownTab,
                      ]),
                      allowed: Boolean(
                        moveViewer.isSuccess &&
                        moveViewer.data &&
                        hasOwnedSource &&
                        view?.viewer_is_owner &&
                        !offline &&
                        !query.isError &&
                        !source.isError,
                      ),
                    }}
                    onChange={changeTab}
                    showByokTab={showByokTab}
                    value={shownTab}
                  />
                ) : (
                  <div
                    aria-hidden
                    className="flex"
                    data-model-source-tabs-loading=""
                  >
                    <div className="inline-flex h-8 items-center gap-0.5 rounded-lg bg-muted p-0.5">
                      <Skeleton className="h-7 w-[88px] rounded-md" />
                      <Skeleton className="h-7 w-[58px] rounded-md opacity-50" />
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : null
        }
      >
        {/* Everything under the tabs starts at one offset and keeps one rhythm,
          so switching tabs never moves the first block. */}
        <div className="flex min-w-0 flex-col gap-8 *:mt-0">
          {source.isError && !switcher.failure && !offline ? (
            <div className="mt-4">
              <FormFeedback tone="danger">
                <span className="flex flex-wrap items-center gap-2">
                  <span>
                    {modelSourceReadErrorCopy(
                      source.error instanceof TeamHubError
                        ? source.error.code
                        : undefined,
                      t,
                    )}
                  </span>
                  <button
                    className="font-medium underline underline-offset-2 disabled:opacity-50"
                    disabled={source.isFetching}
                    onClick={() => void source.refetch()}
                    type="button"
                  >
                    {t(source.isFetching ? m.retrying : commonMessages.retry)}
                  </button>
                </span>
              </FormFeedback>
            </div>
          ) : null}
          {switcher.failure ? (
            <div className="mt-4">
              <FormFeedback tone="danger">{switcher.failure}</FormFeedback>
            </div>
          ) : null}
          {refreshError ? (
            <div className="mt-4">
              <FormFeedback tone="danger">
                {actionErrorCopy(refreshError, t)}
              </FormFeedback>
            </div>
          ) : null}
          {switching ? (
            <p
              className="mt-4 flex items-center gap-2 text-sm text-muted-foreground"
              role="status"
            >
              <Spinner size={14} />
              {t(m.switchingComputer, { computer: computerName })}
            </p>
          ) : null}
          {handoff.pendingName ? (
            <Button size="compact" onClick={() => handoff.select(null)}>
              {t(m.cancelSwitch, { name: handoff.pendingName })}
            </Button>
          ) : null}
          {feedback}
          {gatewayRestored ? (
            <div className="mt-4">
              <FormFeedback tone="success">
                {t(magpieGatewayMessages.restoredNotice)}
              </FormFeedback>
            </div>
          ) : null}
          {promoteGatewayBanner ? (
            <MagpieGatewayCard
              computerId={computerId}
              computerName={computerName}
              isLocalDesktop={isLocalDesktop}
              offline={offline}
              onRestored={() => setGatewayRestored(true)}
              onSwitchToLocal={
                shownTab === "local" ? undefined : () => changeTab("local")
              }
              onTakenOver={() => setGatewayRestored(false)}
              placement="banner"
              tenantId={tenantId}
              view={gatewayView}
              viewerIsOwner={hasOwnedSource}
            />
          ) : null}
          {status && shownTab === "subscription" ? (
            <>
              {offline && view ? (
                <Notice>
                  <OfflineMessage
                    lastSeenAt={view.computer?.last_seen_at}
                    messages={[m.offlineByok, m.offlineByokLastSeen]}
                    name={view.computer?.display_name || computerName}
                    tenantId={tenantId}
                  />
                </Notice>
              ) : null}
              <SubscriptionPanel
                agents={source.data?.agents}
                computer={computer}
                computerName={computerName}
                disabled={switching || offline}
                footerSlot={
                  showByokGatewayOnboarding ? (
                    <MagpieSubscriptionEntry
                      disabled={switching || offline}
                      onOpenGuide={() => changeTab("byok")}
                    />
                  ) : magpieActive && !showByokTab ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
                      <span>{t(m.magpieDirectByokEntry)}</span>
                      <button
                        className="font-medium text-app-link underline-offset-2 hover:underline disabled:pointer-events-none disabled:opacity-50"
                        disabled={switching || offline}
                        onClick={() => changeTab("byok")}
                        type="button"
                      >
                        {t(m.magpieDirectByokAction)}
                      </button>
                    </div>
                  ) : null
                }
                magpieActive={magpieActive}
                magpieTakenOverRuntimes={magpieTakenOverRuntimes}
                offline={offline}
                status={status}
                switcher={switcher}
                tenantId={tenantId}
              />
            </>
          ) : null}
          {status && shownTab === "self_hosted" ? (
            <>
              {offline && view ? (
                <Notice>
                  <OfflineMessage
                    lastSeenAt={view.computer?.last_seen_at}
                    messages={[m.offlineByok, m.offlineByokLastSeen]}
                    name={view.computer?.display_name || computerName}
                    tenantId={tenantId}
                  />
                </Notice>
              ) : null}
              <ByokPanel
                computerId={computerId}
                disabled={switching || offline}
                draft={current?.self_hosted}
                hosted
                key={`self_hosted:${byokDraftKey}`}
                onDraftChange={(next) =>
                  setDrafts({
                    ...current,
                    key: byokDraftKey,
                    self_hosted: next ?? undefined,
                  })
                }
                status={status}
                switcher={switcher}
                tenantId={tenantId}
                visible
              />
            </>
          ) : null}
          {status &&
          (shownTab === "byok" ||
            (byokVisited && shownTab !== "self_hosted")) ? (
            <div hidden={shownTab !== "byok"}>
              {shownTab === "byok" && offline && view ? (
                <Notice>
                  <OfflineMessage
                    lastSeenAt={view.computer?.last_seen_at}
                    messages={[m.offlineByok, m.offlineByokLastSeen]}
                    name={view.computer?.display_name || computerName}
                    tenantId={tenantId}
                  />
                </Notice>
              ) : null}
              {shownTab === "byok" && magpieActive ? (
                <div className="mt-5">
                  <FormFeedback tone="info">
                    {magpieTakenOverRuntimeLabels.length > 0
                      ? t(m.byokMagpieActiveNotice, {
                          runtimes: joinList(magpieTakenOverRuntimeLabels, t),
                        })
                      : t(m.byokMagpieActiveNoticeGeneric)}
                  </FormFeedback>
                </div>
              ) : shownTab === "byok" && magpieReadyNotActive ? (
                <div className="mt-5">
                  <FormFeedback tone="info">
                    {t(m.byokMagpieReadyNotice)}
                  </FormFeedback>
                </div>
              ) : shownTab === "byok" && status.mode === "subscription" ? (
                <div className="mt-6">
                  <FormFeedback tone="info">
                    {formatSubscriptionNotice(status.runtime, t)}
                  </FormFeedback>
                </div>
              ) : null}
              {shownTab === "byok" && showByokGatewayOnboarding ? (
                <MagpieGatewayCard
                  computerId={computerId}
                  computerName={computerName}
                  isLocalDesktop={isLocalDesktop}
                  offline={offline}
                  onRestored={() => setGatewayRestored(true)}
                  onSwitchToLocal={() => changeTab("local")}
                  onTakenOver={() => setGatewayRestored(false)}
                  placement="byok"
                  tenantId={tenantId}
                  view={gatewayView}
                  viewerIsOwner={hasOwnedSource}
                />
              ) : null}
              <ByokPanel
                collapsibleManual={gatewaySupported}
                computerId={computerId}
                disabled={switching || offline}
                draft={current?.byok}
                hosted={false}
                key={`byok:${byokDraftKey}`}
                onDraftChange={(next) =>
                  setDrafts({
                    ...current,
                    byok: next ?? undefined,
                    key: byokDraftKey,
                  })
                }
                status={status}
                switcher={switcher}
                tenantId={tenantId}
                visible={shownTab === "byok"}
              />
            </div>
          ) : null}
          {status &&
          (shownTab === "byok" ||
            shownTab === "self_hosted" ||
            shownTab === "subscription") ? null : view ? (
            <>
              {status?.mode === "subscription" && !magpieActive ? (
                <div className="mt-5">
                  <FormFeedback tone="info">
                    {formatSubscriptionNotice(status.runtime, t)}
                  </FormFeedback>
                </div>
              ) : null}
              <Library
                blocker={blocker}
                computer={computer}
                dialog={dialog}
                isLocalDesktop={isLocalDesktop}
                logsPanelOpen={logsPanelOpen}
                modelSourceUnavailable={modelSourceUnavailable}
                offline={offline}
                onCloseLogs={() => setLogsPanelOpen(false)}
                onLocalModelIntent={() => triggerPiPrewarm("local")}
                onRefresh={recheckMemory}
                onSwitchToByok={status ? () => changeTab("byok") : undefined}
                handoff={handoff}
                rechecking={refresh.isPending || settingUp}
                setDialog={setDialog}
                status={status}
                switching={switching}
                switchingModelId={
                  switcher.pending?.mode === "local"
                    ? switcher.pending.local_model_id
                    : undefined
                }
                tenantId={tenantId}
                view={view}
              />
            </>
          ) : query.isError ? (
            <EmptyState
              action={
                <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
                  {onOpenDefaultComputer ? (
                    <Button
                      onClick={onOpenDefaultComputer}
                      size="compact"
                      tone="primary"
                    >
                      {defaultComputerName
                        ? t(m.openComputer, { name: defaultComputerName })
                        : t(m.openMyComputers)}
                    </Button>
                  ) : null}
                  <Button onClick={() => void query.refetch()} size="compact">
                    {t(commonMessages.tryAgain)}
                  </Button>
                </div>
              }
              title={
                displayName === undefined
                  ? t(m.loadFailedTitleThisComputer)
                  : t(m.loadFailedTitle, { name: displayName })
              }
            >
              {actionErrorCopy(queryErrorCode, t)}
            </EmptyState>
          ) : (
            <ModelsLoadingSkeleton label={t(m.loadingModels)} />
          )}
        </div>
      </SettingsPageBody>
    </>
  );
}

/**
 * A Computer is offline, with when it was last seen once known. `messages`
 * holds the sentence without and with that time.
 */
function OfflineMessage({
  lastSeenAt,
  messages,
  name,
  tenantId,
}: {
  lastSeenAt: string | null | undefined;
  messages:
    | readonly [typeof m.offlineByok, typeof m.offlineByokLastSeen]
    | readonly [typeof m.offlineLibrary, typeof m.offlineLibraryLastSeen]
    | readonly [typeof m.offlineReadOnly, typeof m.offlineReadOnlyLastSeen];
  name: string;
  tenantId: string;
}) {
  const translation = useTranslation();
  const tags = {
    link: (text: ReactNode) => (
      <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
    ),
    strong: (text: ReactNode) => (
      <span className="text-foreground">{text}</span>
    ),
  };
  return lastSeenAt ? (
    <RichMessage
      message={messages[1]}
      tags={tags}
      values={{ name, time: relativeTime(lastSeenAt, translation) }}
    />
  ) : (
    <RichMessage message={messages[0]} tags={tags} values={{ name }} />
  );
}

function Library({
  blocker,
  computer,
  dialog,
  isLocalDesktop = false,
  logsPanelOpen = false,
  modelSourceUnavailable = false,
  offline: computerOffline,
  onCloseLogs,
  onLocalModelIntent,
  onRefresh,
  onSwitchToByok,
  handoff,
  rechecking,
  setDialog,
  status,
  switching,
  switchingModelId,
  tenantId,
  view,
}: {
  blocker: ReturnType<typeof hostBlocker>;
  computer?: InventoryComputer;
  dialog: Dialog | null;
  isLocalDesktop?: boolean;
  logsPanelOpen?: boolean;
  modelSourceUnavailable?: boolean;
  offline: boolean;
  onCloseLogs?: () => void;
  onLocalModelIntent?: () => void;
  onRefresh: () => void;
  onSwitchToByok?: () => void;
  handoff: ReturnType<typeof useLocalModelHandoff>;
  rechecking: boolean;
  setDialog: (dialog: Dialog | null) => void;
  status: ModelSourceStatus | undefined;
  switching: boolean;
  switchingModelId: string | undefined;
  tenantId: string;
  view: LocalModelsView;
}) {
  const t = useT();
  const showModelEngineering =
    resolveLayoutPolicyFromContext(
      useInterfaceMode(),
    ).showModelEngineeringTelemetry;
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const computerId = view.computer?.computer_id ?? computer?.computer_id ?? "";
  const name =
    view.computer?.display_name ?? computer?.display_name ?? t(m.thisComputer);
  const offline = computerOffline || view.computer?.status === "offline";
  const readOnly = !view.viewer_is_owner;
  const canManageAgents = !readOnly;
  const computerRuntimes = Array.isArray(computer?.runtimes)
    ? computer.runtimes
    : [];
  const piReady =
    !computer ||
    computerRuntimes.some(
      (runtime) => runtime?.type === "pi" && runtime.status === "ready",
    );
  const canSwitchAgents =
    !offline &&
    canManageAgents &&
    piReady &&
    (status?.direct_pi === true || !status?.mode || status.mode === "local");
  // Each row opens and closes on its own.
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [failure, setFailure] = useState<LocalModelActionFailure | null>(null);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] =
    useState<LocalModelPendingSwitch | null>(null);
  const completedSwitchKeyRef = useRef<string | null>(null);
  // An action the Computer accepted, shown on its row until a snapshot moves
  // the model on: a different status, error, or a newer snapshot.
  const [accepted, setAccepted] = useState<
    Record<string, AcceptedLocalModelAction>
  >({});
  const identityQuery = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: canManageAgents,
  });
  const anotherMeQuery = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled: canManageAgents,
  });
  const agentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: canManageAgents,
  });
  const availabilityQuery = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    enabled: canManageAgents,
  });
  const identityActors = Array.isArray(identityQuery.data?.actors)
    ? identityQuery.data.actors
    : [];
  const currentActorId = identityActors.find(
    (candidate) => candidate?.tenant_id === tenantId,
  )?.id;
  const assignableAgents = useMemo(
    () =>
      canManageAgents
        ? assignableLocalModelAgents({
            agents: agentsQuery.data?.items,
            anotherMeActorId: anotherMeQuery.data?.agent_actor_id,
            availability: availabilityQuery.data?.items,
            computer,
            computerId,
            currentActorId,
          })
        : [],
    [
      agentsQuery.data?.items,
      anotherMeQuery.data?.agent_actor_id,
      availabilityQuery.data?.items,
      canManageAgents,
      computer,
      computerId,
      currentActorId,
    ],
  );
  const entries = useMemo(
    () => (view.available ? modelEntries(view) : []),
    [view],
  );
  const sections = useMemo(() => buildModelGroups(entries), [entries]);
  const hasExpandedInstalledModel = sections.myModels.some((group) =>
    expandedKeys.has(group.key),
  );
  const staticMetricsQuery = useQuery({
    ...localModelsStaticMetricsQueryOptions(client, tenantId, computerId),
    enabled:
      view.available &&
      view.viewer_is_owner &&
      !offline &&
      hasExpandedInstalledModel,
  });
  const [blockedOpen, setBlockedOpen] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const cleanupPanelId = useId();
  const storage = useMemo(
    () =>
      diskStorageSummary(
        view,
        entries,
        (entry) =>
          usedByAgentNames(entry, assignableAgents, computerId).length === 0,
      ),
    [assignableAgents, computerId, entries, view],
  );
  const [selectedAngle, setSelectedAngle] = useState<LocalModelAngle>("all");
  const [visionOnly, setVisionOnly] = useState(false);
  const [fitsComputerId, setFitsComputerId] = useState(computerId);
  const [fitsOnly, setFitsOnly] = useState<boolean>(() =>
    readPersistedFitsOnly(computerId),
  );
  const [selectedVariantByGroup, setSelectedVariantByGroup] = useState<
    Record<string, string>
  >({});
  if (fitsComputerId !== computerId) {
    setFitsComputerId(computerId);
    setFitsOnly(readPersistedFitsOnly(computerId));
    setSelectedVariantByGroup({});
  }
  const effectiveAngle = showModelEngineering ? selectedAngle : "all";
  const applyVisionFilter = effectiveAngle === "chat_vision" && visionOnly;
  const activeFilterCriteria = {
    fitsOnly,
    visionOnly: applyVisionFilter,
  };
  const multimodalStatusQuery = useQuery({
    ...localMultimodalStatusQueryOptions(client, tenantId, computerId),
    enabled: view.available && view.viewer_is_owner,
  });
  const multimodalStatus = useMemo(
    () =>
      multimodalStatusQuery.data === undefined
        ? undefined
        : normalizeMultimodalStatus(multimodalStatusQuery.data),
    [multimodalStatusQuery.data],
  );
  const hardwareAccelQuery = useQuery({
    ...localHardwareAccelQueryOptions(client, tenantId, computerId),
    enabled: view.available && view.viewer_is_owner,
  });
  const voiceCounts = useVoiceModelCounts({
    computerId,
    enabled: view.available && view.viewer_is_owner,
    tenantId,
  });
  const [multimodalError, setMultimodalError] = useState<string | null>(null);
  const [multimodalPendingKey, setMultimodalPendingKey] = useState<
    string | null
  >(null);
  const multimodalAction = useMutation({
    mutationFn: (request: LocalMultimodalActionRequest) =>
      actOnLocalComputerMultimodal(client, tenantId, computerId, request),
    mutationKey: localMultimodalActionMutationKey(tenantId, computerId),
    onError: (error) => {
      const reason =
        error instanceof TeamHubError && error.message.trim()
          ? error.message.trim()
          : null;
      setMultimodalError(
        reason
          ? t(m.multimodalManageActionFailed, { reason })
          : t(m.multimodalManageFallbackError),
      );
    },
    onMutate: (request) => {
      setMultimodalError(null);
      setMultimodalPendingKey(`${request.target_type}:${request.target_id}`);
    },
    onSettled: () => {
      setMultimodalPendingKey(null);
      void queryClient.invalidateQueries({
        queryKey: localMultimodalStatusQueryKey(tenantId, computerId),
      });
    },
    onSuccess: (response) => {
      const normalized = normalizeMultimodalStatus(response?.status);
      if (normalized.computer_id === computerId) {
        queryClient.setQueryData(
          localMultimodalStatusQueryKey(tenantId, computerId),
          normalized,
        );
      }
    },
  });
  const find = (modelId: string) =>
    entries.find((entry) => entry.model.id === modelId);
  const { dispatch: dispatchModelAction, mutationKey } = useLocalModelAction({
    client,
    computerId,
    find,
    handoff,
    observedAt: view.observed_at,
    onUpgradeEngineBusy: ({ busyAgents, busyCode, modelId }) =>
      setDialog({ busyAgents, busyCode, kind: "upgradeEngine", modelId }),
    queryClient,
    setAccepted,
    setFailure,
    setPendingSwitch,
    tenantId,
  });
  const assignMutation = useMutation({
    mutationFn: ({
      agent,
      piModel,
    }: {
      agent: AssignableLocalModelAgent;
      piModel: string;
      preserveError?: boolean;
    }) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          body: {
            expected_configuration_revision: agent.configurationRevision,
            runtime: buildLocalModelRuntimeUpdate(
              agent,
              piModel,
              computerId,
              computer,
            ),
          },
          params: { path: { agentId: agent.actorId, tenantId } },
        }),
      ),
    onError: (error, variables) => {
      if (!variables.preserveError) {
        setAssignError(
          error instanceof Error ? error.message : translate(m.assignFailed),
        );
      }
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
      ]);
    },
    onMutate: (variables) => {
      if (!variables.preserveError) {
        setAssignError(null);
      }
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(
        tenantAgentsQueryKey(tenantId),
        (current: { items: TeamHubTenantAgent[] } | undefined) =>
          current
            ? {
                ...current,
                items: (Array.isArray(current.items) ? current.items : []).map(
                  (item) =>
                    item?.actor?.id === updated.actor?.id
                      ? { ...item, ...updated }
                      : item,
                ),
              }
            : current,
      );
      queryClient.setQueryData(
        localModelsQueryKey(tenantId, computerId),
        (current: LocalModelsView | undefined) => {
          if (!current?.available) return current;
          const placement =
            updated.runtime?.placement?.type === "local"
              ? updated.runtime.placement
              : undefined;
          const onThisComputerPi =
            placement?.computer_id === computerId &&
            placement.runtime_type === "pi";
          const currentModels = Array.isArray(current.models)
            ? current.models
            : [];
          return {
            ...current,
            models: currentModels.map((item) => {
              const existingUsedBy = Array.isArray(item.used_by)
                ? item.used_by
                : [];
              const without = existingUsedBy.filter(
                (user) => user?.agent_id !== updated.agent_management_id,
              );
              const matches =
                onThisComputerPi &&
                sameLocalPiModel(item.model.pi_model, updated.runtime?.model);
              return {
                ...item,
                used_by: matches
                  ? [
                      ...without,
                      {
                        agent_id: updated.agent_management_id,
                        name: updated.actor?.display_name ?? "",
                      },
                    ]
                  : without,
              };
            }),
          };
        },
      );
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: localModelsQueryKey(tenantId, computerId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
      ]);
    },
  });
  const { mutateAsync: applyAgentAssignment } = assignMutation;
  const sending = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (mutation) =>
      mutation.state.variables as LocalModelActionInput | undefined,
  });
  // The action each row shows as under way: one being sent, or one accepted
  // that no snapshot reflects yet. Offline snapshots stay as last reported.
  const requests = new Map<string, LocalModelAction>();
  if (!offline) {
    for (const [modelId, request] of Object.entries(accepted)) {
      const current = find(modelId);
      if (
        request.observedAt === view.observed_at &&
        request.from === current?.status &&
        request.errorCode === current?.model.error?.code &&
        request.upgradeState === current?.model.engine_update?.upgrade_state
      )
        requests.set(modelId, request.action);
    }
  }
  for (const input of sending) {
    if (input) requests.set(input.modelId, input.action);
  }
  // A download the Computer accepted is a job it can cancel before the
  // first progress reaches a snapshot; every other request holds the row.
  const busy = (modelId: string) =>
    requests.has(modelId) &&
    (requests.get(modelId) !== "download" ||
      sending.some((input) => input?.modelId === modelId));
  const pendingLoadInFlight = pendingSwitch
    ? requests.get(pendingSwitch.modelId) === "load"
    : false;
  useEffect(() => {
    if (!pendingSwitch) return;
    const target = entries.find(
      (entry) => entry.model.id === pendingSwitch.modelId,
    );
    if (
      !target ||
      (!pendingLoadInFlight &&
        (target.status === "failed" ||
          target.status === "available" ||
          target.status === "unavailable"))
    ) {
      setPendingSwitch(null);
      return;
    }
    if (target.status !== "loaded") return;
    if (!target.model.pi_model) return;
    const key = `${pendingSwitch.modelId}:${view.observed_at ?? ""}:${pendingSwitch.agentIds.join(",")}`;
    if (completedSwitchKeyRef.current === key) return;
    completedSwitchKeyRef.current = key;
    const piModel = target.model.pi_model;
    const matching = assignableAgents.filter(
      (agent) =>
        pendingSwitch.agentIds.includes(agent.actorId) &&
        !isAgentUsingModel(target, agent, computerId),
    );
    const busySkipped = matching.filter((agent) => agent.busy);
    const targets = matching.filter((agent) => !agent.busy);
    setPendingSwitch(null);
    const busyMessage = busySkipped.length
      ? translate(m.assignBusy, {
          agents: joinList(
            busySkipped.map((agent) => agent.name),
            translate,
          ),
          model: target.model.name,
        })
      : null;
    if (busyMessage) {
      setAssignError(busyMessage);
    }
    if (!targets.length) return;
    void (async () => {
      const results: PromiseSettledResult<unknown>[] = [];
      let remaining = targets;
      // Switch Another Me first so TeamHub syncs follower Agents before their
      // own requests arrive, avoiding a lock race that would detach followers.
      if (targets[0]?.isAnotherMe) {
        const [first, ...rest] = targets;
        remaining = rest;
        try {
          const value = await applyAgentAssignment({
            agent: first,
            piModel,
            preserveError: true,
          });
          results.push({ status: "fulfilled", value });
        } catch (reason) {
          results.push({ status: "rejected", reason });
        }
      }
      if (remaining.length) {
        results.push(
          ...(await Promise.allSettled(
            remaining.map((agent) =>
              applyAgentAssignment({ agent, piModel, preserveError: true }),
            ),
          )),
        );
      }
      const failedNames = targets
        .filter((_, index) => results[index]?.status === "rejected")
        .map((agent) => agent.name);
      const failureMessage = failedNames.length
        ? translate(m.assignFailedNamed, {
            agents: joinList(failedNames, translate),
            model: target.model.name,
          })
        : null;
      const combined =
        busyMessage && failureMessage
          ? translate(m.sentences, {
              first: busyMessage,
              second: failureMessage,
            })
          : (busyMessage ?? failureMessage);
      if (combined) setAssignError(combined);
    })();
  }, [
    applyAgentAssignment,
    assignableAgents,
    computerId,
    entries,
    pendingLoadInFlight,
    pendingSwitch,
    view.observed_at,
  ]);
  // A dialog stays open across snapshots, so its confirm checks the model
  // and Computer as they are now, the way the row's buttons do.
  const confirmable = (
    entry: ModelEntry,
    action: "load" | "remove" | "unload",
  ) =>
    !offline &&
    !readOnly &&
    !requests.has(entry.model.id) &&
    !downloadStopped(entry.model) &&
    actionStatuses[action].includes(entry.status);
  const dialogEntry =
    dialog && "modelId" in dialog && dialog.modelId
      ? find(dialog.modelId)
      : undefined;
  const dialogMakeRoomFilterBlocked =
    dialog?.kind === "makeRoom" &&
    Boolean(
      dialogEntry &&
      !isEntryMatchingFilters(dialogEntry, activeFilterCriteria, view),
    );
  const dialogPool = dialogEntry
    ? poolOf(view, dialogEntry.model.pool)
    : undefined;
  const makeRoom =
    dialog?.kind === "makeRoom" && dialogEntry
      ? (loadCheck(view, dialogEntry.model) ??
        (dialogPool
          ? {
              freeBytes: poolFreeBytes(dialogPool),
              kept: [],
              loaded: [],
              needBytes: requiredLoadBytes(dialogEntry.model),
              pool: dialogPool,
            }
          : null))
      : null;
  const failedEntry = failure ? find(failure.modelId) : undefined;
  const debugCopy =
    view.available && view.debug ? debugBannerCopy(view.debug, t) : undefined;
  const blockerCopy =
    view.available && blocker ? hostBlockerCopy(blocker, t) : undefined;

  function confirmLoad(
    unloadFirst: string[],
    agentIds: string[],
    force = false,
  ) {
    if (!dialogEntry || dialog?.kind !== "makeRoom") return;
    // Re-verify target variant eligibility against the latest snapshot and
    // active filters right before dispatching load/eviction so a stale dialog
    // can never force-load an unfit variant after a snapshot refresh.
    const latestEntry = find(dialogEntry.model.id);
    if (
      !latestEntry ||
      !confirmable(latestEntry, "load") ||
      !isEntryMatchingFilters(latestEntry, activeFilterCriteria, view)
    ) {
      setDialog(null);
      showToast({
        message: t(ux.makeRoomVariantNoLongerFitsToast, {
          name: modelBaseName(dialogEntry.model),
        }),
        tone: "neutral",
      });
      return;
    }
    const modelId = latestEntry.model.id;
    const input: LocalModelActionInput = {
      action: "load",
      modelId,
      unloadFirst,
      ...(force ? { force } : {}),
    };
    completedSwitchKeyRef.current = null;
    handoff.select(dialog.switchSource ? input : null, latestEntry.model.name);
    setPendingSwitch(
      !dialog.switchSource && canSwitchAgents && agentIds.length
        ? { agentIds, modelId }
        : null,
    );
    act(input);
  }

  function act(input: LocalModelActionInput) {
    dispatchModelAction(input, () => {
      setDialog(null);
      if (
        input.action === "cancel" ||
        input.action === "remove" ||
        input.action === "unload"
      ) {
        handoff.cancel(input);
        if (pendingSwitch?.modelId === input.modelId) setPendingSwitch(null);
      }
      if (input.action === "download" || input.action === "load") {
        onLocalModelIntent?.();
      }
    });
  }

  function load(entry: ModelEntry) {
    if (loadCheck(view, entry.model))
      setDialog({ kind: "makeRoom", modelId: entry.model.id });
    else act({ action: "load", modelId: entry.model.id });
  }

  function switchForAgents(entry: ModelEntry) {
    if (entry.status === "idle" && loadCheck(view, entry.model)) {
      setDialog({
        kind: "makeRoom",
        modelId: entry.model.id,
        switchSource: true,
      });
      return;
    }
    setPendingSwitch(null);
    if (entry.status === "idle") {
      const input: LocalModelActionInput = {
        action: "load",
        modelId: entry.model.id,
      };
      handoff.select(input, entry.model.name);
      act(input);
    } else {
      handoff.switchToLocal(entry.model.id);
    }
  }

  function unload(entry: ModelEntry) {
    if (usedByAgentNames(entry, assignableAgents, computerId).length)
      setDialog({ kind: "unload", modelId: entry.model.id });
    else act({ action: "unload", modelId: entry.model.id });
  }

  function upgradeEngine(entry: ModelEntry) {
    // Idle (unloaded) models upgrade in place with zero running-model disruption.
    if (entry.status === "idle") {
      act({ action: "upgrade_engine", modelId: entry.model.id });
      return;
    }
    setDialog({ kind: "upgradeEngine", modelId: entry.model.id });
  }

  const unavailable = view.available
    ? undefined
    : libraryUnavailableCopy(view.reason?.code, name, t, {
        modelSourceUnavailable,
      });
  const sourceModel =
    status?.mode === "local" ? (status.runtime_model ?? "") : "";
  const independent = independentKitModel(sourceModel)
    ? runtimeModelLabel({ id: sourceModel, label: sourceModel }, t)
    : undefined;
  const setup = setupAction(view);
  const canRetryUnavailable =
    !offline && !readOnly && (view.reason?.code === "TOOL_FAILED" || setup);
  const pendingSwitchTarget = pendingSwitch
    ? find(pendingSwitch.modelId)
    : undefined;
  const pendingSwitchNames: string[] = [];
  if (pendingSwitch) {
    const pendingIds = new Set(pendingSwitch.agentIds);
    for (const agent of assignableAgents) {
      if (pendingIds.has(agent.actorId)) pendingSwitchNames.push(agent.name);
    }
  }

  const desktopDriver = useDesktopDriverUpdate(
    isLocalDesktop && !offline && !readOnly,
  );
  const driverInstallState = desktopDriver?.installState;
  const [driverBannerDismissed, setDriverBannerDismissed] = useState(false);
  const [spotlightDismissed, setSpotlightDismissed] = useState(
    isFeaturedSpotlightDismissed,
  );
  const resumedDriverVersionRef = useRef<string | null>(null);
  const onRefreshRef = useRef(onRefresh);
  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    if (
      !isLocalDesktop ||
      offline ||
      readOnly ||
      driverInstallState?.phase !== "completed"
    ) {
      return;
    }
    if (resumedDriverVersionRef.current === driverInstallState.version) return;
    resumedDriverVersionRef.current = driverInstallState.version;
    onRefreshRef.current();
  }, [driverInstallState, isLocalDesktop, offline, readOnly]);

  const resumeModelEntry =
    driverInstallState?.phase === "completed" &&
    driverInstallState.resumeModelId
      ? find(driverInstallState.resumeModelId)
      : undefined;
  const resumeModelDownloadable = resumeModelEntry?.status === "available";
  const showDriverResumeBanner =
    !driverBannerDismissed &&
    (driverInstallState?.phase === "completed" ||
      driverInstallState?.phase === "reboot_required");

  function dismissDriverBanner() {
    setDriverBannerDismissed(true);
    void desktopDriver?.api.clearInstallState?.().catch(() => undefined);
  }

  // A direct-Pi Computer's Agents name their models themselves, so its
  // recorded runtime_model says nothing about which model they use.
  const isModelSelected = (entry: ModelEntry) =>
    status?.direct_pi !== true &&
    status?.mode === "local" &&
    (entry.status === "loaded" || entry.status === "idle") &&
    Boolean(
      status.runtime_model &&
      (sameLocalPiModel(entry.model.pi_model, status.runtime_model) ||
        entry.model.id === status.runtime_model),
    );

  // A direct-Pi Computer in local mode assigns models per Agent in Runtime
  // settings; Use stays where it switches the Computer back from BYOK or a
  // subscription, beside Start, which loads a model for the Agents that name
  // it without moving the rest, and on older Computers whose Agents follow
  // one model.
  const canUseModelForAgents = (entry: ModelEntry) =>
    !offline &&
    !readOnly &&
    Boolean(status) &&
    (status?.direct_pi !== true ||
      status.mode !== "local" ||
      Boolean(independent)) &&
    (entry.status === "loaded" ||
      (entry.status === "idle" && entry.model.fit !== "none")) &&
    !isModelSelected(entry);

  const variantControls: VariantRowControls = {
    canUseForAgents: (entry) => canUseModelForAgents(entry),
    isBusy: (id) => offline || readOnly || switching || busy(id),
    isSelectedForAgents: (entry) => isModelSelected(entry),
    onCancel: (id) => act({ action: "cancel", modelId: id }),
    onDownload: (id) => act({ action: "download", modelId: id }),
    onLoad: (entry) => load(entry),
    onUnload: (entry) => unload(entry),
    onUseForAgents: (entry) => switchForAgents(entry),
    requestedOf: (id) => requests.get(id),
    switchingModelId,
  };

  const pageStorageFootprint = buildPageStorageSegments(
    view,
    multimodalStatus,
    t,
  );

  const allGroupsForPruning = [
    ...sections.myModels,
    ...(sections.spotlight ? [sections.spotlight] : []),
    ...sections.market,
    ...sections.blocked,
  ];
  // Immediately prune stale or disqualified variant selections when a snapshot
  // refreshes or filters tighten so expired variants can never resurrect.
  const prunedSelectedVariants = pruneSelectedVariantsByGroup(
    selectedVariantByGroup,
    allGroupsForPruning,
    activeFilterCriteria,
    view,
  );
  if (
    Object.keys(prunedSelectedVariants).length !==
    Object.keys(selectedVariantByGroup).length
  ) {
    setSelectedVariantByGroup(prunedSelectedVariants);
  }

  const renderModelGroup = (group: ModelCardGroup, inSpotlight = false) => {
    const rowVariants = filterGroupVariants(group, activeFilterCriteria, view);
    const { autoSwitchedForFit, entry } = resolveActiveVariantResolution(
      group,
      prunedSelectedVariants[group.key],
      activeFilterCriteria,
      view,
    );
    const modelId = entry.model.id;
    const selectedForAgents = isModelSelected(entry);
    const canUseForAgents = canUseModelForAgents(entry);
    // Only an engine update blocked on the driver offers it, in the details.
    const driverReason: DriverUpdateReason | undefined =
      entry.model.engine_update?.available &&
      !entry.model.engine_update.upgradeable &&
      entry.model.engine_update.blocked_reason === "cuda_driver_update_required"
        ? {}
        : undefined;
    return (
      <ModelRow
        agents={agentsQuery.data?.items}
        assignableAgents={assignableAgents}
        autoSwitchedForFit={autoSwitchedForFit}
        computer={computer}
        disabled={offline || readOnly || switching || busy(modelId)}
        entry={entry}
        expanded={expandedKeys.has(group.key)}
        inSpotlight={inSpotlight}
        isLocalDesktop={isLocalDesktop}
        key={group.key}
        onCancel={() => act({ action: "cancel", modelId })}
        onCancelEngineUpgrade={() => act({ action: "cancel", modelId })}
        onDownload={() => act({ action: "download", modelId })}
        onLoad={() => load(entry)}
        onPresetApplied={(event) => {
          if (event.appliedMode === "reloaded") {
            void queryClient.invalidateQueries({
              queryKey: localModelsQueryKey(tenantId, computerId),
            });
          }
        }}
        onRemove={() => setDialog({ kind: "remove", modelId })}
        onSelectVariant={(nextModelId) => {
          if (
            !rowVariants.some((variant) => variant.model.id === nextModelId)
          ) {
            return;
          }
          setSelectedVariantByGroup((prev) => ({
            ...prev,
            [group.key]: nextModelId,
          }));
        }}
        onToggle={() =>
          setExpandedKeys((current) => {
            const next = new Set(current);
            if (!next.delete(group.key)) next.add(group.key);
            return next;
          })
        }
        onUnload={() => unload(entry)}
        onUpdateDriver={
          driverReason
            ? () =>
                setDialog({
                  kind: "updateDriver",
                  modelId,
                  reason: driverReason,
                })
            : undefined
        }
        onUpgradeEngine={() => upgradeEngine(entry)}
        onUseForAgents={
          canUseForAgents ? () => switchForAgents(entry) : undefined
        }
        requested={requests.get(modelId)}
        selectedForAgents={selectedForAgents}
        staticMetrics={matchStaticMetricsForModel(
          entry.model,
          staticMetricsQuery.data,
        )}
        switchingForAgents={switchingModelId === modelId}
        useReplacesStart={status?.direct_pi !== true}
        variantControls={variantControls}
        variants={rowVariants}
        view={view}
      />
    );
  };

  function handleDismissSpotlight() {
    dismissFeaturedSpotlight();
    setSpotlightDismissed(true);
  }

  const showSpotlight = !blocker && !spotlightDismissed;
  const spotlightNode =
    showSpotlight && !sections.featuredInstalled ? (
      <FeaturedModelSpotlight onDismiss={handleDismissSpotlight}>
        {sections.spotlight ? renderModelGroup(sections.spotlight, true) : null}
      </FeaturedModelSpotlight>
    ) : null;
  // Without its card the featured model is listed like any other: in the
  // Market, or among the models this computer cannot use.
  const looseFeatured = spotlightNode ? undefined : sections.spotlight;
  const featuredBlocked =
    looseFeatured?.defaultEntry.status === "unavailable" &&
    blockedReason(looseFeatured.defaultEntry.model) !== "disk";
  const marketGroups =
    looseFeatured && !featuredBlocked
      ? [looseFeatured, ...sections.market]
      : sections.market;
  const blockedGroups =
    looseFeatured && featuredBlocked
      ? [looseFeatured, ...sections.blocked]
      : sections.blocked;

  const isUnifiedHost = hasUnifiedMultimodalHost(view);
  const allChatGroups = [
    ...sections.myModels,
    ...(spotlightNode && sections.spotlight ? [sections.spotlight] : []),
    ...marketGroups,
  ];
  const chatFilterTotalCount = allChatGroups.filter((group) =>
    isGroupMatchingFilters(group, { fitsOnly, visionOnly: false }, view),
  ).length;
  const chatFilterVisionCount = allChatGroups.filter((group) =>
    isGroupMatchingFilters(group, { fitsOnly, visionOnly: true }, view),
  ).length;
  const fitsGroupCount = allChatGroups.filter((group) =>
    isGroupMatchingFilters(
      group,
      { fitsOnly: true, visionOnly: applyVisionFilter },
      view,
    ),
  ).length;
  function handleChangeFitsOnly(next: boolean) {
    writePersistedFitsOnly(computerId, next);
    setFitsOnly(next);
    if (next) {
      setSelectedVariantByGroup((prev) =>
        pruneSelectedVariantsByGroup(
          prev,
          allGroupsForPruning,
          { fitsOnly: true, visionOnly: applyVisionFilter },
          view,
        ),
      );
    }
  }
  const liveMultimodalModels =
    multimodalStatus?.available === true &&
    Array.isArray(multimodalStatus.models)
      ? multimodalStatus.models
      : [];
  const retrievalCount =
    liveMultimodalModels.length > 0
      ? liveMultimodalModels.filter((item) => item?.modality === "retrieval")
          .length
      : isUnifiedHost
        ? 2
        : 0;
  const mediaCount =
    liveMultimodalModels.length > 0
      ? liveMultimodalModels.filter(
          (item) => item?.modality === "image" || item?.modality === "video",
        ).length
      : isUnifiedHost
        ? 3
        : 0;
  const ocrCount =
    liveMultimodalModels.length > 0
      ? liveMultimodalModels.filter((item) => item?.modality === "ocr").length
      : 1;
  const asrCount = voiceCounts.asrTotal ?? 0;
  const ttsCount = voiceCounts.ttsTotal ?? 0;
  const liveCustomCount =
    multimodalStatus?.available === true &&
    Array.isArray(multimodalStatus.custom_models)
      ? multimodalStatus.custom_models.length
      : null;
  const angleCounts: LocalModelAngleCounts = {
    all:
      allChatGroups.length +
      asrCount +
      ttsCount +
      retrievalCount +
      ocrCount +
      mediaCount +
      (liveCustomCount ?? 0),
    asr: voiceCounts.asrTotal,
    chat_vision: allChatGroups.length,
    custom: liveCustomCount,
    media: mediaCount,
    ocr: ocrCount,
    retrieval: retrievalCount,
    tts: voiceCounts.ttsTotal,
  };
  const showCrossPlatformInAll =
    !isUnifiedHost &&
    Boolean(
      multimodalStatus?.available === true &&
      ((Array.isArray(multimodalStatus.engines) &&
        multimodalStatus.engines.length > 0) ||
        liveMultimodalModels.length > 0),
    );
  const matchesChatFilters = (group: ModelCardGroup) =>
    isGroupMatchingFilters(group, activeFilterCriteria, view);
  const failedEntryEligible = Boolean(
    failedEntry &&
    isEntryMatchingFilters(failedEntry, activeFilterCriteria, view),
  );
  const logsFailedModelId =
    failedEntryEligible && failure
      ? failure.modelId
      : entries.find(
          (item) =>
            item.status === "failed" &&
            isEntryMatchingFilters(item, activeFilterCriteria, view),
        )?.model.id;
  const filteredMyModels = sections.myModels.filter(matchesChatFilters);
  const filteredMarketGroups = marketGroups.filter(matchesChatFilters);
  const filteredBlockedGroups = fitsOnly
    ? []
    : blockedGroups.filter(matchesChatFilters);
  const hasActiveChatFilter = applyVisionFilter || fitsOnly;
  const filteredSpotlightNode = hasActiveChatFilter
    ? sections.spotlight && matchesChatFilters(sections.spotlight)
      ? spotlightNode
      : null
    : spotlightNode;
  const showAllOverview = effectiveAngle === "all";
  const showChatList = showAllOverview || effectiveAngle === "chat_vision";

  return (
    <>
      {offline ? (
        <Notice>
          <OfflineMessage
            lastSeenAt={view.computer?.last_seen_at}
            messages={
              readOnly
                ? [m.offlineReadOnly, m.offlineReadOnlyLastSeen]
                : [m.offlineLibrary, m.offlineLibraryLastSeen]
            }
            name={name}
            tenantId={tenantId}
          />
        </Notice>
      ) : null}
      {readOnly && !offline ? (
        <Notice>{t(m.readOnlyNotice, { name })}</Notice>
      ) : null}
      {isLocalDesktop && !readOnly && !offline && showChatList ? (
        <ModelReusePanel scope={JSON.stringify([tenantId, computerId])} />
      ) : null}
      {independent ? (
        <Notice>{t(m.independentKit, { model: independent })}</Notice>
      ) : null}
      {unavailable ? (
        <EmptyState
          action={
            canRetryUnavailable ||
            (onSwitchToByok && !readOnly) ||
            (modelSourceUnavailable && !readOnly) ? (
              <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                {onSwitchToByok && !readOnly ? (
                  <Button
                    onClick={onSwitchToByok}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.switchToByok)}
                  </Button>
                ) : null}
                {canRetryUnavailable ? (
                  <Button
                    loading={rechecking}
                    onClick={onRefresh}
                    size="compact"
                  >
                    {t(setup ?? commonMessages.tryAgain)}
                  </Button>
                ) : null}
                {modelSourceUnavailable && !readOnly ? (
                  <ComputersLink className="text-sm" tenantId={tenantId}>
                    {t(m.openComputers)}
                  </ComputersLink>
                ) : null}
              </div>
            ) : undefined
          }
          title={
            independent && view.reason?.code === "TOOL_NOT_INSTALLED"
              ? t(m.libraryOnDevice, { computer: name })
              : unavailable.title
          }
        >
          {unavailable.body}
        </EmptyState>
      ) : (
        <>
          {showModelEngineering ? (
            <>
              <ModelAngleTabs
                activeAngle={selectedAngle}
                counts={angleCounts}
                onSelectAngle={(nextAngle) => {
                  setSelectedAngle(nextAngle);
                  if (nextAngle !== "chat_vision") {
                    setVisionOnly(false);
                  }
                }}
              />
              <EngineLogsPanel
                client={client}
                computerId={computerId}
                failedModelId={logsFailedModelId}
                isLocalDesktop={isLocalDesktop}
                offline={offline}
                onClose={() => onCloseLogs?.()}
                onResetComplete={onRefresh}
                open={logsPanelOpen}
                readOnly={readOnly}
                tenantId={tenantId}
              />
            </>
          ) : null}
          {showAllOverview &&
          (storage.diskFreeBytes !== undefined ||
            storage.downloadedCount > 0) ? (
            <section
              aria-label={t(m.storageSummaryRegion)}
              className={cn(
                "mt-3 rounded-xl border px-4 py-3",
                storage.lowDisk
                  ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]"
                  : "border-border bg-card",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums text-muted-foreground">
                  {storage.diskFreeBytes !== undefined ? (
                    <span className="font-medium text-foreground">
                      {t(m.storageFreeOnDisk, {
                        free: formatGigabytes(storage.diskFreeBytes, t),
                      })}
                    </span>
                  ) : null}
                  {storage.diskFreeBytes !== undefined &&
                  storage.downloadedCount > 0 ? (
                    <span aria-hidden>·</span>
                  ) : null}
                  {storage.downloadedCount > 0 ? (
                    <span>
                      {t(m.storageUsedByModels, {
                        count: storage.downloadedCount,
                        size: formatGigabytes(storage.downloadedBytes, t),
                      })}
                    </span>
                  ) : null}
                  {storage.lowDisk ? (
                    <span className="inline-flex items-center gap-1 rounded-md bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-xs font-medium text-app-warning">
                      <Icon icon={Alert02Icon} size={12} />
                      {t(m.storageLowDisk)}
                    </span>
                  ) : null}
                </div>
                {!readOnly && storage.reclaimable.length > 0 ? (
                  <button
                    aria-controls={cleanupPanelId}
                    aria-expanded={cleanupOpen}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                    onClick={() => setCleanupOpen((current) => !current)}
                    type="button"
                  >
                    <span>
                      {t(m.cleanUpUnusedModels, {
                        size: formatGigabytes(storage.reclaimableBytes, t),
                      })}
                    </span>
                    <Icon
                      className={cn(
                        "shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
                        !cleanupOpen && "-rotate-90",
                      )}
                      icon={ArrowDown01Icon}
                      size={14}
                    />
                  </button>
                ) : null}
              </div>
              {pageStorageFootprint.segments.length > 1 ||
              (pageStorageFootprint.segments.length === 1 &&
                pageStorageFootprint.segments[0]?.id !== "free") ? (
                <StorageFootprintBar
                  ariaLabel={t(m.storageBreakdownAria)}
                  className="mt-2.5"
                  formatBytes={(bytes) => formatGigabytes(bytes, t)}
                  segments={pageStorageFootprint.segments}
                  totalBytes={pageStorageFootprint.totalBytes}
                />
              ) : null}
              {!readOnly && cleanupOpen && storage.reclaimable.length > 0 ? (
                <AutoHeight>
                  <div
                    className="mt-3 space-y-2 border-t border-border pt-3"
                    id={cleanupPanelId}
                  >
                    <p className="text-xs text-muted-foreground">
                      {t(m.cleanupDescription)}
                    </p>
                    <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
                      {storage.reclaimable.map((entry) => {
                        const modelId = entry.model.id;
                        const removing = requests.get(modelId) === "remove";
                        return (
                          <li
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                            key={modelId}
                          >
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                              <span className="truncate font-medium text-foreground">
                                {entry.model.name}
                              </span>
                              <span
                                className={cn(
                                  "rounded-sm px-1.5 py-0.5 text-[11px]",
                                  entry.status === "failed"
                                    ? "bg-[var(--app-status-danger-surface)] text-app-danger"
                                    : "bg-muted text-muted-foreground",
                                )}
                              >
                                {t(
                                  entry.status === "failed"
                                    ? m.statusFailed
                                    : m.statusIdle,
                                )}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-2.5">
                              <span className="tabular-nums text-muted-foreground">
                                {formatGigabytes(entry.model.download_bytes, t)}
                              </span>
                              <Button
                                aria-label={t(m.removeModel, {
                                  name: entry.model.name,
                                })}
                                data-voice-risk="never"
                                disabled={offline || switching || busy(modelId)}
                                loading={removing}
                                onClick={() =>
                                  setDialog({ kind: "remove", modelId })
                                }
                                size="compact"
                                tone="danger"
                              >
                                {t(commonMessages.remove)}
                              </Button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                </AutoHeight>
              ) : null}
            </section>
          ) : null}
          {showModelEngineering && effectiveAngle === "asr" ? (
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName={name}
              computerOffline={offline}
              mode="asr"
              tenantId={tenantId}
            />
          ) : null}
          {showModelEngineering && effectiveAngle === "tts" ? (
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName={name}
              computerOffline={offline}
              mode="tts"
              tenantId={tenantId}
            />
          ) : null}
          {showModelEngineering && effectiveAngle === "retrieval" ? (
            <MultiAngleMultimodalPanel
              actionError={multimodalError}
              focus="retrieval"
              hardwareAccel={hardwareAccelQuery.data}
              liveStatus={multimodalStatus}
              offline={offline}
              onManageAction={(request) => multimodalAction.mutate(request)}
              pendingTargetKey={multimodalPendingKey}
              readOnly={readOnly}
            />
          ) : null}
          {showModelEngineering && effectiveAngle === "ocr" ? (
            <OcrAnglePanel
              actionError={multimodalError}
              computerId={computerId}
              hardwareAccel={hardwareAccelQuery.data}
              liveStatus={multimodalStatus}
              offline={offline}
              onManageAction={(request) => multimodalAction.mutate(request)}
              onOpenVisionModels={() => {
                setSelectedAngle("chat_vision");
                setVisionOnly(true);
              }}
              pendingTargetKey={multimodalPendingKey}
              readOnly={readOnly}
              tenantId={tenantId}
            />
          ) : null}
          {showModelEngineering && effectiveAngle === "media" ? (
            <MultiAngleMultimodalPanel
              actionError={multimodalError}
              focus="media"
              hardwareAccel={hardwareAccelQuery.data}
              liveStatus={multimodalStatus}
              offline={offline}
              onManageAction={(request) => multimodalAction.mutate(request)}
              pendingTargetKey={multimodalPendingKey}
              readOnly={readOnly}
            />
          ) : null}
          {showModelEngineering && effectiveAngle === "custom" ? (
            <CustomModelsAnglePanel
              computerId={computerId}
              offline={offline}
              onSwitchToByok={onSwitchToByok}
              readOnly={readOnly}
              tenantId={tenantId}
            />
          ) : null}
          {failure ? (
            <div className="mt-6">
              <FormFeedback tone="danger">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {(() => {
                      const reason =
                        failure.code === "LOCAL_MODEL_NO_ROOM"
                          ? loadNoRoomRefusalCopy(failure.refusal, t)
                          : failure.code === "LOCAL_MODEL_MEMORY_INSUFFICIENT"
                            ? memoryInsufficientRefusalCopy(failure.refusal, t)
                            : actionErrorCopy(
                                failure.code,
                                t,
                                failure.refusal?.detail,
                              );
                      return failedEntry
                        ? t(m.modelFailure, {
                            name: failedEntry.model.name,
                            reason,
                          })
                        : reason;
                    })()}
                  </span>
                  {!offline && !readOnly ? (
                    <span className="flex flex-wrap items-center gap-1.5">
                      {(failure.code === "LOCAL_MODEL_NO_ROOM" ||
                        (failure.code === "LOCAL_MODEL_MEMORY_INSUFFICIENT" &&
                          (failedEntry?.status === "idle" ||
                            failedEntry?.status === "failed"))) &&
                      failedEntry &&
                      failedEntryEligible ? (
                        <>
                          <Button
                            disabled={busy(failure.modelId)}
                            onClick={() => load(failedEntry)}
                            size="compact"
                            tone="secondary"
                          >
                            {t(commonMessages.retry)}
                          </Button>
                          {failure.refusal?.canForce === true ? (
                            <Button
                              disabled={busy(failure.modelId)}
                              onClick={() =>
                                act({
                                  action: "load",
                                  force: true,
                                  modelId: failure.modelId,
                                })
                              }
                              size="compact"
                              title={t(m.loadAnywayWarning)}
                              tone="ghost"
                            >
                              {t(m.actionLoadAnyway)}
                            </Button>
                          ) : null}
                        </>
                      ) : null}
                      <ResetDefaultsActionButton
                        client={client}
                        computerId={computerId}
                        disabled={busy(failure.modelId)}
                        isLocalDesktop={isLocalDesktop}
                        modelId={
                          failedEntryEligible ? failure.modelId : undefined
                        }
                        onResetComplete={() => {
                          setFailure(null);
                          onRefresh();
                        }}
                        onRetryModel={
                          failedEntryEligible && failedEntry
                            ? () => load(failedEntry)
                            : undefined
                        }
                        tenantId={tenantId}
                        tone="subtle"
                      />
                    </span>
                  ) : null}
                </span>
              </FormFeedback>
            </div>
          ) : null}
          {assignError ? (
            <div className="mt-6">
              <FormFeedback tone="danger">{assignError}</FormFeedback>
            </div>
          ) : null}
          {pendingSwitchTarget && pendingSwitchNames.length ? (
            <div className="mt-6">
              <FormFeedback tone="info">
                {t(m.willSwitch, {
                  agents: joinList(pendingSwitchNames, t),
                  model: pendingSwitchTarget.model.name,
                })}
              </FormFeedback>
            </div>
          ) : null}
          {showDriverResumeBanner && driverInstallState ? (
            <aside
              aria-label={t(m.driverResumeBannerRegion)}
              className={cn(
                "mt-5 flex flex-col items-start justify-between gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center",
                driverInstallState.phase === "completed"
                  ? "bg-[var(--app-status-success-surface)]/75"
                  : "bg-[var(--app-status-warning-surface)]/75",
              )}
            >
              <div className="min-w-0 flex-1">
                <p
                  className={cn(
                    "text-sm font-medium",
                    driverInstallState.phase === "completed"
                      ? "text-app-success"
                      : "text-app-warning",
                  )}
                >
                  {driverInstallState.phase === "completed"
                    ? t(m.driverResumeReadyTitle, {
                        version: driverInstallState.version,
                      })
                    : t(m.driverResumeRebootTitle)}
                </p>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  {driverInstallState.phase === "completed"
                    ? resumeModelEntry && resumeModelDownloadable
                      ? t(m.driverResumeReadyModelBody, {
                          model: resumeModelEntry.model.name,
                        })
                      : t(m.driverResumeReadyBody)
                    : t(m.driverResumeRebootBody, {
                        version: driverInstallState.version,
                      })}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {driverInstallState.phase === "completed" &&
                resumeModelEntry &&
                resumeModelDownloadable ? (
                  <Button
                    onClick={() => {
                      dismissDriverBanner();
                      act({
                        action: "download",
                        modelId: resumeModelEntry.model.id,
                      });
                    }}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.driverResumeDownloadModel, {
                      model: resumeModelEntry.model.name,
                    })}
                  </Button>
                ) : null}
                <Button
                  data-voice-close
                  onClick={dismissDriverBanner}
                  size="compact"
                  tone="subtle"
                >
                  {t(m.driverResumeDismiss)}
                </Button>
              </div>
            </aside>
          ) : null}
          {debugCopy ? (
            <aside
              aria-label={t(m.debugBannerRegion)}
              className="mt-5 flex flex-col items-start justify-between gap-3 rounded-2xl bg-[var(--app-status-warning-surface)]/75 px-4 py-3.5 sm:flex-row sm:items-center"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Icon
                  className="mt-0.5 shrink-0 text-app-warning"
                  icon={Alert02Icon}
                  size={16}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-app-warning">
                    {debugCopy.title}
                  </p>
                  <p className="mt-0.5 text-sm text-muted-foreground">
                    {debugCopy.body}
                  </p>
                </div>
              </div>
            </aside>
          ) : null}
          {blocker && blockerCopy ? (
            <aside
              aria-label={t(m.hostBlockerRegion)}
              className={cn(
                "mt-5 flex flex-col items-start justify-between gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center",
                blocker.code === "GPU_UNSUPPORTED"
                  ? "bg-muted/50"
                  : "bg-[var(--app-status-warning-surface)]/75",
              )}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Icon
                  className={cn(
                    "mt-0.5 shrink-0",
                    blocker.code === "GPU_UNSUPPORTED"
                      ? "text-muted-foreground"
                      : "text-app-warning",
                  )}
                  icon={
                    blocker.code === "GPU_UNSUPPORTED"
                      ? InformationCircleIcon
                      : Alert02Icon
                  }
                  size={16}
                />
                <div className="min-w-0 flex-1">
                  <p
                    className={cn(
                      "text-sm font-medium",
                      blocker.code === "GPU_UNSUPPORTED"
                        ? "text-foreground"
                        : "text-app-warning",
                    )}
                  >
                    {blockerCopy.title}
                  </p>
                  <p className="mt-0.5 text-sm text-muted-foreground">
                    {blockerCopy.body}
                  </p>
                </div>
              </div>
              {blocker.code === "GPU_UNSUPPORTED" ? (
                onSwitchToByok && !readOnly ? (
                  <Button
                    className="shrink-0"
                    onClick={onSwitchToByok}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.switchToByok)}
                  </Button>
                ) : null
              ) : blocker.code === "DRIVER_UPDATE_REQUIRED" ? (
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    onClick={() =>
                      setDialog({
                        kind: "updateDriver",
                        reason: blocker,
                      })
                    }
                    size="compact"
                    tone="primary"
                  >
                    {t(m.updateDriverAction)}
                  </Button>
                  {!offline && !readOnly ? (
                    <Button
                      loading={rechecking}
                      onClick={onRefresh}
                      size="compact"
                      tone="subtle"
                    >
                      {t(m.recheckMemory)}
                    </Button>
                  ) : null}
                </div>
              ) : !offline && !readOnly ? (
                <Button
                  className="shrink-0"
                  loading={rechecking}
                  onClick={onRefresh}
                  size="compact"
                  tone="subtle"
                >
                  {t(m.recheckMemory)}
                </Button>
              ) : null}
            </aside>
          ) : null}
          {showChatList ? (
            <>
              {entries.length > 0 ? (
                effectiveAngle === "chat_vision" ? (
                  <div className="mt-4 flex flex-wrap items-center gap-1.5 [&>[data-chat-vision-filter]]:mt-0">
                    <ChatVisionFilterBar
                      onChangeVisionOnly={setVisionOnly}
                      totalCount={chatFilterTotalCount}
                      visionCount={chatFilterVisionCount}
                      visionOnly={visionOnly}
                    />
                    <FitsComputerFilterChip
                      active={fitsOnly}
                      count={fitsGroupCount}
                      onToggle={() => handleChangeFitsOnly(!fitsOnly)}
                    />
                  </div>
                ) : (
                  <AllModelsQuickFilterBar
                    fitsCount={fitsGroupCount}
                    fitsOnly={fitsOnly}
                    onChangeFitsOnly={handleChangeFitsOnly}
                    totalCount={allChatGroups.length}
                  />
                )
              ) : null}
              {entries.length === 0 ? (
                <EmptyState title={t(m.noModelsTitle)}>
                  {t(m.noModelsBody, { name })}
                </EmptyState>
              ) : fitsOnly &&
                filteredMyModels.length === 0 &&
                !filteredSpotlightNode &&
                filteredMarketGroups.length === 0 &&
                filteredBlockedGroups.length === 0 ? (
                <FitsComputerEmptyState
                  combinedWithVision={applyVisionFilter}
                  onReset={() => {
                    handleChangeFitsOnly(false);
                    setVisionOnly(false);
                  }}
                />
              ) : applyVisionFilter &&
                filteredMyModels.length === 0 &&
                !filteredSpotlightNode &&
                filteredMarketGroups.length === 0 &&
                filteredBlockedGroups.length === 0 ? (
                <ChatVisionEmptyState onReset={() => setVisionOnly(false)} />
              ) : (
                <section
                  aria-label={t(m.title)}
                  className="flex flex-col gap-8"
                >
                  {filteredMyModels.length > 0 ? (
                    <SettingsSection title={t(m.sectionMyModels)}>
                      <div
                        className={cn(settingsCardClassName, "overflow-hidden")}
                      >
                        {filteredMyModels.map((group) =>
                          renderModelGroup(group),
                        )}
                      </div>
                    </SettingsSection>
                  ) : null}
                  {filteredSpotlightNode}
                  {filteredMarketGroups.length > 0 ||
                  filteredBlockedGroups.length > 0 ? (
                    <SettingsSection title={t(m.sectionModelMarket)}>
                      {filteredMarketGroups.length > 0 ? (
                        <div
                          className={cn(
                            settingsCardClassName,
                            "overflow-hidden",
                          )}
                        >
                          {filteredMarketGroups.map((group) =>
                            renderModelGroup(group),
                          )}
                        </div>
                      ) : null}
                      {filteredBlockedGroups.length > 0 ? (
                        <div className="grid gap-2">
                          <button
                            aria-expanded={blockedOpen}
                            className="flex w-fit items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => setBlockedOpen((open) => !open)}
                            type="button"
                          >
                            <Icon
                              className={cn(
                                "transition-transform duration-150 motion-reduce:transition-none",
                                blockedOpen && "rotate-90",
                              )}
                              icon={ArrowRight01Icon}
                              size={14}
                            />
                            {t(m.sectionBlocked, {
                              count: filteredBlockedGroups.length,
                            })}
                          </button>
                          <AutoHeight open={blockedOpen}>
                            <div
                              className={cn(
                                settingsCardClassName,
                                "overflow-hidden",
                              )}
                            >
                              {filteredBlockedGroups.map((group) =>
                                renderModelGroup(group),
                              )}
                            </div>
                          </AutoHeight>
                        </div>
                      ) : null}
                    </SettingsSection>
                  ) : null}
                </section>
              )}
            </>
          ) : null}
          {showModelEngineering ? (
            <div className="space-y-3">
              <HardwareAccelCard
                computerId={computerId}
                offline={offline}
                readOnly={readOnly}
                tenantId={tenantId}
                view={view}
              />
              {showChatList ? (
                <LiveHardwareBudgetBar
                  client={client}
                  computerId={computerId}
                  liveMultimodalStatus={multimodalStatus}
                  offline={offline}
                  tenantId={tenantId}
                  view={view}
                />
              ) : null}
            </div>
          ) : null}
          {showModelEngineering && showAllOverview ? (
            <>
              <MultimodalBudgetSection
                actionError={multimodalError}
                hideSummaryBar
                liveStatus={multimodalStatus}
                offline={offline}
                onManageAction={(request) => multimodalAction.mutate(request)}
                pendingTargetKey={multimodalPendingKey}
                readOnly={readOnly}
                view={view}
              />
              {showCrossPlatformInAll ? (
                <MultiAngleMultimodalPanel
                  actionError={multimodalError}
                  focus="all"
                  hardwareAccel={hardwareAccelQuery.data}
                  liveStatus={multimodalStatus}
                  offline={offline}
                  onManageAction={(request) => multimodalAction.mutate(request)}
                  pendingTargetKey={multimodalPendingKey}
                  readOnly={readOnly}
                />
              ) : null}
              {voiceCounts.asrTotal !== null ||
              voiceCounts.ttsTotal !== null ? (
                <VoiceModelsOverviewCard
                  asrInstalled={voiceCounts.asrInstalled}
                  asrTotal={voiceCounts.asrTotal}
                  onSelectAngle={(angle) => setSelectedAngle(angle)}
                  tenantId={tenantId}
                  ttsInstalled={voiceCounts.ttsInstalled}
                  ttsTotal={voiceCounts.ttsTotal}
                />
              ) : null}
              {computerId ? (
                <VadStatusCard
                  compact
                  computerId={computerId}
                  offline={offline}
                  tenantId={tenantId}
                />
              ) : null}
              {computerId ? (
                <LocalAiTopologyPanel
                  computerId={computerId}
                  liveMultimodalStatus={multimodalStatus}
                  offline={offline}
                  status={status}
                  tenantId={tenantId}
                  view={view}
                />
              ) : null}
              {!readOnly ? (
                <div className="mt-6">
                  <ComputeMeshSection
                    computerId={computerId}
                    online={!offline}
                    teamHubApi={client.api}
                  />
                </div>
              ) : null}
            </>
          ) : null}
        </>
      )}

      {showModelEngineering && dialog?.kind === "advanced" ? (
        <AdvancedDialog
          footerSlot={
            !readOnly ? (
              <section className="rounded-2xl border border-border/70 bg-muted/30 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <h3 className="text-xs font-medium text-foreground">
                      {t(ux.resetDefaultsAdvancedTitle)}
                    </h3>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t(ux.resetDefaultsAdvancedDescription)}
                    </p>
                  </div>
                  <ResetDefaultsActionButton
                    client={client}
                    computerId={computerId}
                    disabled={offline}
                    isLocalDesktop={isLocalDesktop}
                    onResetComplete={() => {
                      onRefresh();
                      setDialog(null);
                    }}
                    tenantId={tenantId}
                    tone="secondary"
                  />
                </div>
              </section>
            ) : undefined
          }
          onClose={() => setDialog(null)}
          view={view}
        />
      ) : null}
      {dialog?.kind === "updateDriver" ? (
        <UpdateDriverDialog
          isLocalDesktop={isLocalDesktop}
          model={dialogEntry?.model}
          offline={offline}
          onClose={() => setDialog(null)}
          onRecheck={!offline && !readOnly ? onRefresh : undefined}
          reason={dialog.reason}
          rechecking={rechecking}
          view={view}
        />
      ) : null}
      {dialogEntry && makeRoom ? (
        <MakeRoomDialog
          assignableAgents={canSwitchAgents ? assignableAgents : []}
          blockedReason={
            dialogMakeRoomFilterBlocked
              ? t(ux.makeRoomVariantNoLongerFitsNotice)
              : undefined
          }
          check={makeRoom}
          disabled={
            !confirmable(dialogEntry, "load") || dialogMakeRoomFilterBlocked
          }
          entry={dialogEntry}
          onClose={() => setDialog(null)}
          onConfirm={confirmLoad}
          onForceLoad={(ids, agents) => confirmLoad(ids, agents, true)}
          switchSource={
            dialog?.kind === "makeRoom" && Boolean(dialog.switchSource)
          }
          view={view}
        />
      ) : null}
      {dialogEntry && dialog?.kind === "unload" ? (
        <UnloadModelDialog
          assignableAgents={assignableAgents}
          disabled={!confirmable(dialogEntry, "unload")}
          entry={dialogEntry}
          onClose={() => setDialog(null)}
          onConfirm={() =>
            act({ action: "unload", modelId: dialogEntry.model.id })
          }
          view={view}
        />
      ) : null}
      {dialogEntry && dialog?.kind === "remove" ? (
        <RemoveModelDialog
          assignableAgents={assignableAgents}
          disabled={!confirmable(dialogEntry, "remove")}
          entry={dialogEntry}
          isLocalDesktop={isLocalDesktop}
          onClose={() => setDialog(null)}
          onConfirm={() =>
            act({ action: "remove", modelId: dialogEntry.model.id })
          }
          view={view}
        />
      ) : null}
      {dialogEntry && dialog?.kind === "upgradeEngine" ? (
        <UpgradeEngineDialog
          assignableAgents={assignableAgents}
          busyAgents={dialog.busyAgents}
          busyCode={dialog.busyCode}
          disabled={
            offline ||
            readOnly ||
            requests.has(dialogEntry.model.id) ||
            (dialogEntry.status !== "loaded" && dialogEntry.status !== "idle")
          }
          entry={dialogEntry}
          onClose={() => setDialog(null)}
          onConfirm={() =>
            act({ action: "upgrade_engine", modelId: dialogEntry.model.id })
          }
          onDeferUntilIdle={() =>
            act({
              action: "upgrade_engine",
              deferUntilIdle: true,
              modelId: dialogEntry.model.id,
            })
          }
          onForceTerminate={() =>
            act({
              action: "upgrade_engine",
              forceTerminate: true,
              modelId: dialogEntry.model.id,
            })
          }
          view={view}
        />
      ) : null}
    </>
  );
}
