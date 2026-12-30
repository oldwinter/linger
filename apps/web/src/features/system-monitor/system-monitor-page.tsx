import {
  Activity01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { useAirgap } from "@/features/airgap/airgap-context";
import { UsageTelemetryView } from "@/features/usage-telemetry/usage-telemetry-view";
import { usageTelemetryMessages } from "@/features/usage-telemetry/usage-telemetry.messages";
import type { HerdrCoreClient } from "@/features/herdr-core/api";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  ComputerPicker,
  type ComputerPickerOption,
} from "@/features/local-models/computer-picker";
import {
  readLastModelsComputer,
  writeLastModelsComputer,
} from "@/features/local-models/last-models-computer";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
} from "@/features/settings/settings-ui";
import type { EventSourceFactory } from "@/features/teamhub/event-stream";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { RichMessage, useT } from "@/i18n/use-translation";

import { MagpieCockpit } from "./magpie-cockpit";
import { networkMessages as network } from "./network-activity.messages";
import { asNonEmptyString } from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import { resourceManagerMessages } from "@/features/resource-manager/resource-manager.messages";
import { storageManagerMessages } from "@/features/storage-manager-lingerx/storage-manager.messages";
import {
  systemTelemetryQueryOptions,
  type SystemTelemetryStreamStatus,
  useSystemTelemetryStream,
} from "./system-monitor-queries";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

const NetworkActivityPanel = lazy(() => import("./network-activity-panel"));
const ResourceManagerTab = lazy(
  () => import("@/features/resource-manager/resource-manager-tab"),
);
const StorageManagerTab = lazy(
  () => import("@/features/storage-manager-lingerx/storage-manager-tab"),
);
const LazyHerdrCoreComputerDialog = lazy(() =>
  import("@/features/herdr-core/herdr-core-computer-drawer").then((module) => ({
    default: module.HerdrCoreComputerDialog,
  })),
);
const LazyCrystalBudgetSettingsCard = lazy(() =>
  import("@/features/crystal-lingerx/crystal-budget-settings-card").then(
    (module) => ({ default: module.CrystalBudgetSettingsCard }),
  ),
);
const LazyRearviewLedgerCard = lazy(() =>
  import("@/features/rearview-lingerx/rearview-card").then((module) => ({
    default: module.RearviewLedgerCard,
  })),
);

function computersPath(tenantId: string) {
  return `/t/${tenantId}/settings/computers`;
}

function modelsPath(tenantId: string, computerId: string) {
  return `/t/${tenantId}/settings/models?computer=${encodeURIComponent(computerId)}`;
}

function streamBadgeTone(
  status: SystemTelemetryStreamStatus,
): "neutral" | "success" | "warning" {
  switch (status) {
    case "live":
      return "success";
    case "connecting":
    case "reconnecting":
      return "warning";
    case "paused":
    case "offline":
      return "neutral";
  }
}

export type SystemMonitorSurfaceTab =
  | "hardware"
  | "resources"
  | "network"
  | "usage"
  | "storage";

export interface SystemMonitorPageProps {
  /** Optional default tab when opened via an alias route like `/settings/resources`. */
  readonly defaultTab?: SystemMonitorSurfaceTab;
  /** Optional EventSource factory override for tests. */
  readonly eventSourceFactory?: EventSourceFactory;
  /** Optional herdr-core client override for tests. */
  readonly herdrCoreClient?: HerdrCoreClient;
  /** Optional TeamHub base URL override for tests. */
  readonly streamBaseUrl?: string;
}

/**
 * Hardware telemetry view that depends on the TeamHub computer inventory.
 * Isolated from `SystemMonitorPage` so opening `/settings/resources` or
 * `?tab=resources` mounts the direct local Desktop IPC Resource Manager
 * immediately without blocking on TeamHub queries or network failures.
 */
function HardwareMonitorTab({
  eventSourceFactory,
  herdrCoreClient,
  streamBaseUrl,
  tenantId,
}: {
  readonly eventSourceFactory?: EventSourceFactory;
  readonly herdrCoreClient?: HerdrCoreClient;
  readonly streamBaseUrl?: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
  const desktop = useDesktopComputer();
  const [searchParams, setSearchParams] = useSearchParams();
  const computers = inventory.items;
  const linkedId = searchParams.get("computer");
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
  const sharedId = linkedId && !linkedOwned ? linkedId : undefined;
  const computer = sharedId
    ? undefined
    : (linkedOwned ?? savedOwned ?? desktopOwned ?? defaultComputer);

  useEffect(() => {
    if (linkedOwned) {
      writeLastModelsComputer(tenantId, linkedOwned.computer_id);
    }
  }, [linkedOwned, tenantId]);

  function select(computerId: string) {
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

  const desktopComputerId = desktop?.status?.computerId;

  if (sharedId) {
    return (
      <ComputerSystemMonitor
        computerId={sharedId}
        eventSourceFactory={eventSourceFactory}
        herdrCoreClient={herdrCoreClient}
        isDesktopLocalComputer={desktopComputerId === sharedId}
        key={sharedId}
        onSelectComputer={select}
        ownedComputers={computers}
        streamBaseUrl={streamBaseUrl}
        tenantId={tenantId}
      />
    );
  }
  if (computer) {
    return (
      <ComputerSystemMonitor
        computer={computer}
        computerId={computer.computer_id}
        displayName={computer.display_name}
        eventSourceFactory={eventSourceFactory}
        herdrCoreClient={herdrCoreClient}
        isDesktopLocalComputer={desktopComputerId === computer.computer_id}
        key={computer.computer_id}
        onSelectComputer={select}
        ownedComputers={computers}
        streamBaseUrl={streamBaseUrl}
        tenantId={tenantId}
      />
    );
  }
  return (
    <>
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl text-foreground">{t(m.title)}</h1>
        <p className="text-sm text-muted-foreground">{t(m.subtitle)}</p>
      </div>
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
  );
}

/**
 * Settings › System (`settings/system?computer=<id>`): live hardware and
 * local LLM inference telemetry cockpit (Magpie Cockpit).
 */
export function SystemMonitorPage({
  defaultTab = "hardware",
  eventSourceFactory,
  herdrCoreClient,
  streamBaseUrl,
}: SystemMonitorPageProps = {}) {
  const t = useT();
  const layoutPolicy = resolveLayoutPolicyFromContext(useInterfaceMode());
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();

  const tabParam = searchParams.get("tab");
  const activeSurfaceTab: SystemMonitorSurfaceTab =
    tabParam === "storage"
      ? "storage"
      : tabParam === "network"
        ? "network"
        : tabParam === "usage"
          ? "usage"
          : tabParam === "resources"
            ? "resources"
            : tabParam === "hardware"
              ? "hardware"
              : defaultTab;
  // Both the critical-memory alert and the legacy alias link here. The
  // resource manager already provides its own Everyday summary.
  if (
    !layoutPolicy.showSystemEngineeringTabs &&
    activeSurfaceTab !== "resources"
  ) {
    return <EverydayPrivacyStoragePage tenantId={tenantId} />;
  }
  const surfaceTabs: readonly SegmentedTab<SystemMonitorSurfaceTab>[] = [
    { id: "hardware", label: t(usageTelemetryMessages.tabHardwareMonitor) },
    { id: "resources", label: t(resourceManagerMessages.tabTitle) },
    { id: "network", label: t(network.title) },
    { id: "usage", label: t(usageTelemetryMessages.tabUsageContext) },
    { id: "storage", label: t(storageManagerMessages.tabTitle) },
  ];

  function selectSurfaceTab(nextTab: SystemMonitorSurfaceTab) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (nextTab !== defaultTab || nextTab !== "hardware") {
          next.set("tab", nextTab);
        } else {
          next.delete("tab");
        }
        return next;
      },
      { replace: true },
    );
  }

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-col pb-6">
      {layoutPolicy.showSystemEngineeringTabs ? (
        <div className="mb-4 flex min-w-0 items-center justify-between gap-2 overflow-x-auto pb-0.5">
          <SegmentedTabs
            items={surfaceTabs}
            label={t(usageTelemetryMessages.surfaceTabsAria)}
            onChange={selectSurfaceTab}
            value={activeSurfaceTab}
          />
        </div>
      ) : null}
      {activeSurfaceTab === "resources" ? (
        <Suspense fallback={<Skeleton className="h-48 w-full" />}>
          <ResourceManagerTab tenantId={tenantId} />
        </Suspense>
      ) : activeSurfaceTab === "storage" ? (
        <>
          <Suspense fallback={null}>
            <LazyCrystalBudgetSettingsCard key={tenantId} />
          </Suspense>
          <Suspense fallback={<Skeleton className="h-48 w-full" />}>
            <StorageManagerTab tenantId={tenantId} />
          </Suspense>
        </>
      ) : activeSurfaceTab === "network" ? (
        <Suspense fallback={<Skeleton className="h-48 w-full" />}>
          <NetworkActivityPanel
            client={client}
            key={tenantId}
            tenantId={tenantId}
          />
        </Suspense>
      ) : activeSurfaceTab === "usage" ? (
        <UsageTelemetryView tenantId={tenantId} />
      ) : (
        <HardwareMonitorTab
          eventSourceFactory={eventSourceFactory}
          herdrCoreClient={herdrCoreClient}
          streamBaseUrl={streamBaseUrl}
          tenantId={tenantId}
        />
      )}
    </div>
  );
}

function ComputerSystemMonitor({
  computer,
  computerId,
  displayName,
  eventSourceFactory,
  herdrCoreClient,
  isDesktopLocalComputer,
  onSelectComputer,
  ownedComputers,
  streamBaseUrl,
  tenantId,
}: {
  readonly computer?: InventoryComputer;
  readonly computerId: string;
  readonly displayName?: string;
  readonly eventSourceFactory?: EventSourceFactory;
  readonly herdrCoreClient?: HerdrCoreClient;
  readonly isDesktopLocalComputer: boolean;
  readonly onSelectComputer: (computerId: string) => void;
  readonly ownedComputers: readonly InventoryComputer[];
  readonly streamBaseUrl?: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const { client, pageActivity } = useTeamHubRuntime();
  const [paused, setPaused] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const [workbenchState, setWorkbenchState] = useState<{
    readonly open: boolean;
    readonly initialAddress?: string;
  }>({ open: false });

  const initialQuery = useQuery(
    systemTelemetryQueryOptions(client, tenantId, computerId),
  );

  const initialView = initialQuery.data;
  const querySaysUnsupported =
    initialView?.supported === false ||
    (initialQuery.error instanceof TeamHubError &&
      initialQuery.error.code === "SYSTEM_TELEMETRY_UNSUPPORTED");
  const querySaysOffline =
    initialView?.online === false ||
    (initialQuery.error instanceof TeamHubError &&
      initialQuery.error.code === "LOCAL_COMPUTER_OFFLINE");

  // Wait for the initial REST snapshot to confirm the Computer is online,
  // owned, and supports telemetry before opening a persistent SSE stream.
  const shouldStream = Boolean(
    initialView &&
    initialView.online &&
    initialView.supported &&
    initialView.viewer_is_owner,
  );

  const stream = useSystemTelemetryStream({
    baseUrl: streamBaseUrl,
    computerId,
    enabled: shouldStream,
    eventSourceFactory,
    pageActivity,
    paused,
    retryToken,
    tenantId,
  });

  const activeView = stream.view ?? initialView ?? null;
  const computerLabel =
    asNonEmptyString(activeView?.display_name) ??
    asNonEmptyString(displayName) ??
    computerId;

  const isNotOwner = activeView?.viewer_is_owner === false;
  const isUnsupported = activeView?.supported === false || querySaysUnsupported;
  const isOffline =
    activeView?.online === false ||
    (activeView === null &&
      (computer?.status === "offline" || querySaysOffline));

  const effectiveStatus: SystemTelemetryStreamStatus = isOffline
    ? "offline"
    : paused
      ? "paused"
      : initialQuery.isPending && activeView === null
        ? "connecting"
        : activeView?.telemetry
          ? stream.status === "connecting"
            ? "live"
            : stream.status
          : stream.status;

  function statusLabel(status: SystemTelemetryStreamStatus): string {
    switch (status) {
      case "live":
        return t(m.statusLive);
      case "connecting":
        return t(m.statusConnecting);
      case "reconnecting":
        return t(m.statusReconnecting);
      case "paused":
        return t(m.statusPaused);
      case "offline":
        return t(m.statusOffline);
    }
  }

  const pickerOptions: ComputerPickerOption[] = ownedComputers.map((item) => ({
    computerId: item.computer_id,
    displayName: asNonEmptyString(item.display_name) ?? item.computer_id,
    online: item.status === "online",
  }));

  function handleRetry() {
    setRetryToken((current) => current + 1);
    void initialQuery.refetch();
    void queryClient.invalidateQueries({
      queryKey: ["herdr-core", "cockpit-status", computerId],
    });
    void queryClient.invalidateQueries({
      queryKey: ["herdr-core", "cockpit-terminals", computerId],
    });
  }

  function openHerdrWorkbench(address?: string) {
    setWorkbenchState({ open: true, initialAddress: address });
  }

  return (
    <div className="space-y-4">
      {/* Header & Live Controls */}
      <header className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl text-foreground">{t(m.title)}</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {t(m.subtitle)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {pickerOptions.length > 1 && computer ? (
            <ComputerPicker
              onSelect={onSelectComputer}
              options={pickerOptions}
              value={computerId}
            />
          ) : (
            <span className="inline-flex h-7 max-w-full items-center truncate rounded-md border border-border bg-muted/50 px-2.5 text-xs font-medium text-foreground">
              {computerLabel}
            </span>
          )}

          <span
            className={`town-badge town-badge-${streamBadgeTone(effectiveStatus)}`}
            data-stream-status={effectiveStatus}
          >
            {statusLabel(effectiveStatus)}
          </span>

          {!isOffline && !isUnsupported && !isNotOwner ? (
            <Button
              aria-pressed={paused}
              onClick={() => setPaused((current) => !current)}
              size="compact"
              tone="secondary"
            >
              <Icon icon={paused ? PlayIcon : PauseIcon} size={13} />
              {paused ? t(m.resume) : t(m.pause)}
            </Button>
          ) : null}

          <Button
            aria-label={t(m.refresh)}
            loading={initialQuery.isFetching}
            onClick={handleRetry}
            size="compact"
            tone="secondary"
          >
            {initialQuery.isFetching ? null : (
              <Icon icon={RefreshIcon} size={13} />
            )}
            {t(m.refresh)}
          </Button>
        </div>
      </header>

      {/* Main Content or Honest Edge State */}
      {isNotOwner ? (
        <EmptyState title={t(m.ownerOnlyTitle)}>
          {t(m.ownerOnlyBody, { name: computerLabel })}
        </EmptyState>
      ) : isUnsupported ? (
        <EmptyState
          action={
            <Link
              className="mt-4 text-sm font-medium text-app-link underline-offset-2 hover:underline"
              to={computersPath(tenantId)}
            >
              {t(m.openComputers)}
            </Link>
          }
          title={t(m.unsupportedTitle, { name: computerLabel })}
        >
          <RichMessage
            message={m.unsupportedBody}
            tags={{
              link: (text) => (
                <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
              ),
            }}
          />
        </EmptyState>
      ) : isOffline ? (
        <EmptyState
          action={
            <Button
              className="mt-4"
              onClick={handleRetry}
              size="default"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />
              {t(m.retry)}
            </Button>
          }
          title={t(m.computerOfflineTitle, { name: computerLabel })}
        >
          {t(m.computerOfflineBody)}
        </EmptyState>
      ) : activeView?.telemetry ? (
        <>
          {initialQuery.isError ? (
            <FormFeedback tone="danger">{t(m.loadFailedBody)}</FormFeedback>
          ) : null}
          <MagpieCockpit
            computerId={computerId}
            herdrCoreClient={herdrCoreClient}
            isDesktopLocalComputer={isDesktopLocalComputer}
            onOpenHerdrWorkbench={openHerdrWorkbench}
            snapshot={activeView.telemetry}
            teamHubApi={client.api}
            teamHubClient={client}
            tenantId={tenantId}
          />
          <div className="flex items-center justify-end text-xs text-muted-foreground">
            <Link
              className="font-medium text-app-link underline-offset-2 hover:underline"
              to={modelsPath(tenantId, computerId)}
            >
              {t(m.openModels)}
            </Link>
          </div>
        </>
      ) : initialQuery.isError ? (
        <EmptyState
          action={
            <Button
              className="mt-4"
              onClick={handleRetry}
              size="default"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />
              {t(m.retry)}
            </Button>
          }
          title={t(m.loadFailedTitle)}
        >
          {t(m.loadFailedBody)}
        </EmptyState>
      ) : (
        <CockpitLoadingSkeleton label={t(m.loading)} />
      )}

      {workbenchState.open ? (
        <Suspense fallback={null}>
          <LazyHerdrCoreComputerDialog
            client={herdrCoreClient}
            computerId={computerId}
            computerName={computerLabel}
            initialAddress={workbenchState.initialAddress}
            isDesktopLocalComputer={isDesktopLocalComputer}
            onClose={() => setWorkbenchState({ open: false })}
            teamHubApi={client.api}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function CockpitLoadingSkeleton({ label }: { readonly label: string }) {
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="space-y-4"
      role="status"
    >
      <span className="sr-only">{label}…</span>
      <Skeleton className="h-20 w-full rounded-xl" />
      <Skeleton className="h-28 w-full rounded-xl" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Skeleton className="h-72 w-full rounded-xl lg:col-span-7" />
        <Skeleton className="h-72 w-full rounded-xl lg:col-span-5" />
      </div>
    </div>
  );
}

function EmptyState({
  action,
  children,
  title,
}: {
  readonly action?: ReactNode;
  readonly children: ReactNode;
  readonly title: string;
}) {
  return (
    <section
      aria-label={title}
      className="mt-4 flex flex-col items-center rounded-xl border border-border bg-card px-6 py-12 text-center"
    >
      <span className="flex size-14 items-center justify-center rounded-2xl bg-muted text-foreground shadow-outline">
        <Icon icon={Activity01Icon} size={24} />
      </span>
      <h2 className="mt-5 text-lg text-foreground">{title}</h2>
      <p className="mt-1.5 max-w-md text-sm text-muted-foreground">
        {children}
      </p>
      {action}
    </section>
  );
}

function EverydayPrivacyStoragePage({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const t = useT();
  const airgap = useAirgap();
  const airgapDisabled =
    airgap.busy || (airgap.orgPolicyLocked && airgap.enabled);

  return (
    <div data-testid="everyday-privacy-storage-page">
      <SettingsPage title={t(lm.privacyAndStorageTitle)}>
        <p className="-mt-4 text-sm text-muted-foreground">
          {t(lm.privacyAndStorageSubtitle)}
        </p>
        <SettingsSection title={t(lm.privacyControlsHeading)}>
          <SettingsCard>
            <SettingRow
              description={t(lm.privacyLocalOnlyDescription)}
              label={t(lm.privacyLocalOnlyTitle)}
            >
              <input
                aria-label={t(lm.privacyLocalOnlyTitle)}
                checked={airgap.enabled}
                className="agent-connector-switch"
                data-testid="everyday-privacy-airgap-switch"
                data-voice-risk="never"
                disabled={airgapDisabled}
                onChange={(event) => {
                  void airgap.setEnabled(
                    event.target.checked,
                    "everyday-settings",
                  );
                }}
                role="switch"
                type="checkbox"
              />
            </SettingRow>
            <SettingRow
              description={t(lm.privacyAirlockRowDescription)}
              label={t(lm.privacyAirlockRowTitle)}
            >
              <Link
                className={buttonClassName({
                  size: "compact",
                  tone: "secondary",
                })}
                data-testid="everyday-privacy-airlock-link"
                to={`/t/${encodeURIComponent(tenantId)}/settings/privacy-router`}
              >
                {t(lm.privacyAirlockRowAction)}
              </Link>
            </SettingRow>
          </SettingsCard>
        </SettingsSection>

        <Suspense fallback={<Skeleton className="h-44 w-full rounded-2xl" />}>
          <LazyRearviewLedgerCard tenantId={tenantId} />
        </Suspense>
        <Suspense fallback={null}>
          <LazyCrystalBudgetSettingsCard key={tenantId} />
        </Suspense>

        <Suspense fallback={<Skeleton className="h-48 w-full rounded-xl" />}>
          <StorageManagerTab tenantId={tenantId} />
        </Suspense>
      </SettingsPage>
    </div>
  );
}

function ComputersLink({
  children,
  tenantId,
}: {
  readonly children: ReactNode;
  readonly tenantId: string;
}) {
  return (
    <Link
      className="font-medium text-app-link underline-offset-2 hover:underline"
      to={computersPath(tenantId)}
    >
      {children}
    </Link>
  );
}
