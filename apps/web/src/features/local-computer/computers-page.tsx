import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";

import { Add01Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import {
  readLastModelsComputer,
  writeLastModelsComputer,
} from "@/features/local-models/last-models-computer";
import {
  modelSourceQueryKey,
  modelSourceQueryOptions,
} from "@/features/local-models/model-source-queries";
import {
  tenantAgentsQueryKey,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { OpenKitchenSessionsSection } from "@/features/open-kitchen/open-kitchen-sessions-section";
import { SettingsCard, SettingsPage } from "@/features/settings/settings-ui";
import { ToolPanelEmbeddedProvider } from "@/features/settings/tools-lingerx/panels/tool-panel-shell";
import { settingsToolsMessages } from "@/features/settings/tools-lingerx/settings-tools.messages";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";

import { ComputerBrowserConnection } from "./browser-connection/computer-browser-connection";
import { ComputerAppGrants } from "./computer-app-grants";
import {
  computerCanDoPath,
  summarizeComputerPermissions,
} from "./computer-can-do";
import { ComputerDetail } from "./computer-detail";
import { ConnectComputerDialog, NoComputers } from "./computer-empty-states";
import {
  computerPermissionsQueryKey,
  computerPermissionsQueryOptions,
} from "./computer-permissions-api";
import { computerSetupMessages } from "./computer-setup.messages";
import { computersMessages } from "./computers.messages";
import { DesktopConnectComputerDialog } from "./desktop-connect-computer-dialog";
import {
  desktopTailscaleMesh,
  type DesktopTailscaleMeshBridge,
} from "./desktop-tailscale-mesh";
import { DesktopTailscaleMeshSection } from "./desktop-tailscale-mesh-section";
import { useCliInstallAvailable, useDesktopComputer } from "./desktop-computer";
import { subscribeLocalComputerEnrollment } from "./local-computer-enrollment-events";
import {
  localComputersQueryKey,
  localComputersQueryOptions,
} from "./local-computer-queries";
import { RemoveComputerDialog } from "./remove-computer-dialog";

export type ComputersTab = "devices" | "browser" | "computer-use";

export function parseComputersTab(raw: string | null): ComputersTab {
  if (raw === "browser" || raw === "computer-use") {
    return raw;
  }
  return "devices";
}

function isKnownComputersTabParam(raw: string | null): boolean {
  return (
    raw === null ||
    raw === "devices" ||
    raw === "browser" ||
    raw === "computer-use"
  );
}

const LazyToolBrowserPanel = lazy(() =>
  import("@/features/settings/tools-lingerx/panels/tool-browser-panel").then(
    (mod) => ({ default: mod.ToolBrowserPanel }),
  ),
);

const LazyToolComputerUsePanel = lazy(() =>
  import("@/features/settings/tools-lingerx/panels/tool-computer-use-panel").then(
    (mod) => ({ default: mod.ToolComputerUsePanel }),
  ),
);

function ComputersTabFallback({ label }: { readonly label: string }) {
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="space-y-4"
      role="status"
    >
      <span className="sr-only">{label}</span>
      <Skeleton className="h-7 w-44" />
      <Skeleton className="h-44 w-full rounded-2xl" />
    </div>
  );
}

interface DevicesErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallbackMessage: string;
  readonly onError?: () => void;
  readonly onRetry: () => void;
  readonly resetKey: string;
  readonly retryLabel: string;
}

interface DevicesErrorBoundaryState {
  readonly hasError: boolean;
  readonly resetKey: string;
}

class ComputersDevicesErrorBoundary extends Component<
  DevicesErrorBoundaryProps,
  DevicesErrorBoundaryState
> {
  override state: DevicesErrorBoundaryState = {
    hasError: false,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(): Partial<DevicesErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: DevicesErrorBoundaryProps,
    state: DevicesErrorBoundaryState,
  ): DevicesErrorBoundaryState | null {
    if (props.resetKey !== state.resetKey) {
      return { hasError: false, resetKey: props.resetKey };
    }
    return null;
  }

  override componentDidCatch(): void {
    this.props.onError?.();
  }

  override render() {
    if (this.state.hasError) {
      return (
        <SettingsCard divided={false}>
          <div
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-5"
            data-testid="computers-devices-error"
            role="alert"
          >
            <p className="text-sm text-app-danger">
              {this.props.fallbackMessage}
            </p>
            <Button
              onClick={() => {
                this.props.onRetry();
                this.setState({ hasError: false });
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={14} />
              {this.props.retryLabel}
            </Button>
          </div>
        </SettingsCard>
      );
    }
    return this.props.children;
  }
}

export function ComputersPage() {
  const t = useT();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const requestedComputerId = searchParams.get("computer")?.trim() || null;
  const rawTab = searchParams.get("tab");
  const activeTab = parseComputersTab(rawTab);

  const cliInstallAvailable = useCliInstallAvailable();
  const tailscaleMeshBridge = desktopTailscaleMesh();
  const canConnectComputer =
    cliInstallAvailable || Boolean(tailscaleMeshBridge);

  const [hasComputersState, setHasComputersState] = useState<{
    readonly tenantId: string;
    readonly value: boolean;
  }>({ tenantId, value: false });
  const [computerPickerState, setComputerPickerState] = useState<{
    readonly tenantId: string;
    readonly options: readonly {
      readonly computerId: string;
      readonly displayName: string;
      readonly online: boolean;
    }[];
    readonly value: string;
  } | null>(null);
  const chooseComputerRef = useRef<((computerId: string) => void) | null>(null);
  const hasComputers =
    hasComputersState.tenantId === tenantId ? hasComputersState.value : false;

  const [setupOpenState, setSetupOpenState] = useState<{
    readonly tenantId: string;
    readonly open: boolean;
  }>({ tenantId, open: false });
  const setupOpen =
    activeTab === "devices" &&
    setupOpenState.tenantId === tenantId &&
    setupOpenState.open;

  const displayedComputerRef = useRef<{
    readonly tenantId: string;
    readonly computerId: string | null;
  }>({ tenantId, computerId: null });
  const openSetupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (activeTab !== "devices") {
      setSetupOpenState((prev) =>
        prev.open ? { tenantId: prev.tenantId, open: false } : prev,
      );
    }
  }, [activeTab]);

  useEffect(() => {
    if (isKnownComputersTabParam(rawTab)) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("tab");
        return next;
      },
      { replace: true },
    );
  }, [rawTab, setSearchParams]);

  const handleDisplayedComputerChange = useCallback(
    (forTenantId: string, computerId: string | null) => {
      displayedComputerRef.current = {
        tenantId: forTenantId,
        computerId,
      };
    },
    [],
  );

  const handleHasComputersChange = useCallback(
    (forTenantId: string, value: boolean) => {
      setHasComputersState((prev) =>
        prev.tenantId === forTenantId && prev.value === value
          ? prev
          : { tenantId: forTenantId, value },
      );
    },
    [],
  );

  const handleSetupOpenChange = useCallback(
    (open: boolean) => {
      setSetupOpenState({ tenantId, open });
    },
    [tenantId],
  );

  const handleComputerPickerChange = useCallback(
    (
      forTenantId: string,
      next: {
        readonly options: readonly {
          readonly computerId: string;
          readonly displayName: string;
          readonly online: boolean;
        }[];
        readonly value: string;
      } | null,
    ) => {
      setComputerPickerState(next ? { tenantId: forTenantId, ...next } : null);
    },
    [],
  );

  const sectionTabs: readonly SegmentedTab<ComputersTab>[] = [
    { id: "devices", label: t(dm.computersTabDevices) },
    { id: "browser", label: t(settingsToolsMessages.toolBrowser) },
    { id: "computer-use", label: t(settingsToolsMessages.toolComputerUse) },
  ];

  function handleSelectTab(nextTab: ComputersTab) {
    if (nextTab === activeTab) return;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (nextTab === "devices") {
        next.delete("tab");
      } else {
        next.set("tab", nextTab);
        const existingComputer = next.get("computer")?.trim();
        const displayed = displayedComputerRef.current;
        if (
          activeTab === "devices" &&
          !existingComputer &&
          displayed.tenantId === tenantId &&
          displayed.computerId
        ) {
          next.set("computer", displayed.computerId);
        }
      }
      return next;
    });
  }

  const activeComputerPicker =
    activeTab === "devices" &&
    computerPickerState?.tenantId === tenantId &&
    computerPickerState.options.length > 1 ? (
      <ComputerPicker
        onSelect={(computerId) => chooseComputerRef.current?.(computerId)}
        options={computerPickerState.options}
        value={computerPickerState.value}
      />
    ) : null;
  const connectButton =
    activeTab === "devices" && canConnectComputer && hasComputers ? (
      <Button
        aria-label={t(computerSetupMessages.label)}
        onClick={() => openSetupRef.current?.()}
        size="compact"
        tone="subtle"
      >
        <Icon icon={Add01Icon} size={14} />
        {t(computersMessages.connect)}
      </Button>
    ) : null;

  return (
    <SettingsPage
      actions={
        activeComputerPicker || connectButton ? (
          <>
            {activeComputerPicker}
            {connectButton}
          </>
        ) : null
      }
      aria-hidden={activeTab === "devices" && setupOpen ? true : undefined}
      tabs={
        <div data-testid="computers-section-tabs">
          <SegmentedTabs
            items={sectionTabs}
            label={t(dm.computersTabsLabel)}
            onChange={handleSelectTab}
            value={activeTab}
          />
        </div>
      }
      title={t(computersMessages.pageTitle)}
    >
      {activeTab === "browser" ? (
        <ToolPanelEmbeddedProvider>
          <Suspense
            fallback={
              <ComputersTabFallback label={t(commonMessages.loading)} />
            }
          >
            <LazyToolBrowserPanel />
          </Suspense>
        </ToolPanelEmbeddedProvider>
      ) : activeTab === "computer-use" ? (
        <ToolPanelEmbeddedProvider>
          <Suspense
            fallback={
              <ComputersTabFallback label={t(commonMessages.loading)} />
            }
          >
            <LazyToolComputerUsePanel />
          </Suspense>
        </ToolPanelEmbeddedProvider>
      ) : (
        <ComputersDevicesErrorBoundary
          fallbackMessage={t(computersMessages.cannotLoadComputers)}
          onError={() => {
            handleHasComputersChange(tenantId, false);
          }}
          onRetry={() => {
            void Promise.all([
              queryClient.resetQueries({
                queryKey: localComputersQueryKey(tenantId),
              }),
              queryClient.resetQueries({
                queryKey: tenantAgentsQueryKey(tenantId),
              }),
            ]);
          }}
          resetKey={`${tenantId}:${activeTab}`}
          retryLabel={t(commonMessages.retry)}
        >
          <Suspense
            fallback={
              <ComputersTabFallback label={t(commonMessages.loading)} />
            }
          >
            <ComputersDevicesTab
              canConnectComputer={canConnectComputer}
              chooseComputerRef={chooseComputerRef}
              cliInstallAvailable={cliInstallAvailable}
              key={tenantId}
              onComputerPickerChange={handleComputerPickerChange}
              onDisplayedComputerChange={handleDisplayedComputerChange}
              onHasComputersChange={handleHasComputersChange}
              onSetupOpenChange={handleSetupOpenChange}
              openSetupRef={openSetupRef}
              requestedComputerId={requestedComputerId}
              setupOpen={setupOpen}
              tailscaleMeshBridge={tailscaleMeshBridge}
              tenantId={tenantId}
            />
          </Suspense>
        </ComputersDevicesErrorBoundary>
      )}
    </SettingsPage>
  );
}

/**
 * Devices-tab content isolated from `Browser` and `Computer use` tabs so
 * `useSuspenseQuery` inventory/agent failures never block website authorization
 * revocation or other security/privacy controls.
 */
function ComputersDevicesTab({
  canConnectComputer,
  chooseComputerRef,
  cliInstallAvailable,
  onComputerPickerChange,
  onDisplayedComputerChange,
  onHasComputersChange,
  onSetupOpenChange,
  openSetupRef,
  requestedComputerId,
  setupOpen,
  tailscaleMeshBridge,
  tenantId,
}: {
  readonly canConnectComputer: boolean;
  readonly chooseComputerRef: RefObject<((computerId: string) => void) | null>;
  readonly cliInstallAvailable: boolean;
  readonly onComputerPickerChange: (
    forTenantId: string,
    next: {
      readonly options: readonly {
        readonly computerId: string;
        readonly displayName: string;
        readonly online: boolean;
      }[];
      readonly value: string;
    } | null,
  ) => void;
  readonly onDisplayedComputerChange: (
    forTenantId: string,
    computerId: string | null,
  ) => void;
  readonly onHasComputersChange: (forTenantId: string, value: boolean) => void;
  readonly onSetupOpenChange: (open: boolean) => void;
  readonly openSetupRef: RefObject<(() => void) | null>;
  readonly requestedComputerId: string | null;
  readonly setupOpen: boolean;
  readonly tailscaleMeshBridge: DesktopTailscaleMeshBridge | undefined;
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [expectedComputerId, setExpectedComputerId] = useState<string | null>(
    null,
  );
  const [knownComputerIds, setKnownComputerIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [removeComputerId, setRemoveComputerId] = useState<string | null>(null);
  const desktop = useDesktopComputer();

  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
  const { data: agents } = useSuspenseQuery(
    tenantAgentsQueryOptions(client, tenantId),
  );

  // On the desktop, wait to learn which Computer it runs on before picking one.
  const desktopPending = Boolean(desktop && !desktop.settled);
  const [chosenComputerId, setChosenComputerId] = useState<string | null>(null);
  const [shownComputerId, setShownComputerId] = useState<string | null>(null);
  const computerById = (id: string | null | undefined) =>
    inventory.items.find((computer) => computer.computer_id === id);
  const anyOnline = inventory.items.some(
    (computer) => computer.status === "online",
  );
  const requestedComputer = computerById(requestedComputerId);
  const eligibleRequestedComputer =
    requestedComputer && (requestedComputer.status === "online" || !anyOnline)
      ? requestedComputer
      : undefined;
  // Never fall back to the latest `last_seen_at`: heartbeats move it, so each
  // visit would open a different Computer.
  const selectedComputer = desktopPending
    ? undefined
    : (computerById(chosenComputerId) ??
      eligibleRequestedComputer ??
      computerById(desktop?.status?.computerId) ??
      computerById(expectedComputerId) ??
      computerById(shownComputerId) ??
      computerById(readLastModelsComputer(tenantId)) ??
      inventory.items.find((computer) => computer.status === "online") ??
      inventory.items[0]);
  const selectedComputerId = selectedComputer?.computer_id ?? null;
  if (selectedComputerId && selectedComputerId !== shownComputerId) {
    setShownComputerId(selectedComputerId);
  }

  useEffect(() => {
    onDisplayedComputerChange(tenantId, selectedComputerId);
  }, [onDisplayedComputerChange, selectedComputerId, tenantId]);

  useEffect(() => {
    onHasComputersChange(tenantId, inventory.items.length > 0);
  }, [inventory.items.length, onHasComputersChange, tenantId]);

  const openSetup = useCallback(() => {
    setExpectedComputerId(null);
    setKnownComputerIds(
      () => new Set(inventory.items.map(({ computer_id }) => computer_id)),
    );
    onSetupOpenChange(true);
  }, [inventory.items, onSetupOpenChange]);

  useEffect(() => {
    openSetupRef.current = openSetup;
    return () => {
      if (openSetupRef.current === openSetup) {
        openSetupRef.current = null;
      }
    };
  }, [openSetup, openSetupRef]);

  const closeSetup = useCallback(() => {
    onSetupOpenChange(false);
    setExpectedComputerId(null);
    setKnownComputerIds(() => new Set());
  }, [onSetupOpenChange]);

  const resetSetupConnected = useCallback(() => {
    setExpectedComputerId(null);
    setKnownComputerIds(
      () => new Set(inventory.items.map(({ computer_id }) => computer_id)),
    );
  }, [inventory.items]);

  const removeComputer = inventory.items.find(
    (computer) => computer.computer_id === removeComputerId,
  );
  const selectedAgents = selectedComputer
    ? agents.items.filter(
        (agent) =>
          agent.runtime.placement?.type === "local" &&
          agent.runtime.placement.computer_id === selectedComputer.computer_id,
      )
    : [];
  const modelSource = useQuery({
    ...modelSourceQueryOptions(
      client,
      tenantId,
      selectedComputer?.computer_id ?? "",
    ),
    enabled: Boolean(selectedComputer && selectedComputer.status === "online"),
  });
  const macPermissions = useQuery({
    ...computerPermissionsQueryOptions(
      client,
      tenantId,
      selectedComputer?.computer_id ?? "",
      false,
    ),
    enabled: Boolean(
      selectedComputer &&
      selectedComputer.platform === "darwin" &&
      selectedComputer.status === "online",
    ),
  });
  const permissionSummary =
    selectedComputer?.platform === "darwin"
      ? summarizeComputerPermissions(macPermissions.data)
      : undefined;
  const removeAgents = removeComputer
    ? agents.items.filter(
        (agent) =>
          agent.runtime.placement?.type === "local" &&
          agent.runtime.placement.computer_id === removeComputer.computer_id,
      )
    : [];
  const removePendingRef = useRef(false);
  const removeMutation = useMutation({
    mutationFn: (computerId: string) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/local-computers/{computerId}",
          { params: { path: { tenantId, computerId } } },
        ),
      ),
    onSuccess: async () => {
      setRemoveComputerId(null);
      await queryClient.invalidateQueries({
        queryKey: localComputersQueryKey(tenantId),
      });
    },
    onSettled: () => {
      removePendingRef.current = false;
    },
  });
  const setupConnected =
    setupOpen &&
    inventory.items.some((computer) => {
      if (computer.status !== "online") return false;
      return expectedComputerId
        ? computer.computer_id === expectedComputerId
        : !knownComputerIds.has(computer.computer_id);
    });

  useEffect(
    () =>
      subscribeLocalComputerEnrollment((event) => {
        if (event.tenantId !== tenantId) return;
        setExpectedComputerId(event.computerId);
        setChosenComputerId(event.computerId);
      }),
    [tenantId],
  );

  const chooseComputer = useCallback(
    (computerId: string) => {
      setChosenComputerId(computerId);
      writeLastModelsComputer(tenantId, computerId);
    },
    [tenantId],
  );

  useEffect(() => {
    chooseComputerRef.current = chooseComputer;
    return () => {
      if (chooseComputerRef.current === chooseComputer) {
        chooseComputerRef.current = null;
      }
    };
  }, [chooseComputer, chooseComputerRef]);

  useEffect(() => {
    if (selectedComputer && inventory.items.length > 1) {
      onComputerPickerChange(tenantId, {
        options: inventory.items.map((computer) => ({
          computerId: computer.computer_id,
          displayName: computer.display_name,
          online: computer.status === "online",
        })),
        value: selectedComputer.computer_id,
      });
    } else {
      onComputerPickerChange(tenantId, null);
    }
    return () => {
      onComputerPickerChange(tenantId, null);
    };
  }, [inventory.items, onComputerPickerChange, selectedComputer, tenantId]);

  return (
    <>
      <div className="min-w-0">
        {inventory.items.length === 0 ? (
          <NoComputers onConnect={canConnectComputer ? openSetup : undefined} />
        ) : selectedComputer ? (
          <ComputerDetail
            activeRuntime={modelSource.data?.status?.runtime}
            agents={selectedAgents}
            teamHubApi={client.api}
            appGrants={
              <ComputerAppGrants
                computerId={selectedComputer.computer_id}
                tenantId={tenantId}
              />
            }
            browserConnection={
              <ComputerBrowserConnection
                computerId={selectedComputer.computer_id}
                online={selectedComputer.status === "online"}
                tenantId={tenantId}
              />
            }
            canDoHref={
              selectedComputer.platform === "darwin"
                ? computerCanDoPath(tenantId, selectedComputer.computer_id)
                : undefined
            }
            cliInstallAvailable={cliInstallAvailable}
            computer={selectedComputer}
            key={selectedComputer.computer_id}
            localModelsHref={`/t/${tenantId}/settings/models?computer=${encodeURIComponent(selectedComputer.computer_id)}`}
            onConnect={canConnectComputer ? openSetup : undefined}
            onOpenCanDo={
              selectedComputer.platform === "darwin"
                ? () =>
                    void navigate(
                      computerCanDoPath(tenantId, selectedComputer.computer_id),
                    )
                : undefined
            }
            onRefreshStatus={async () => {
              let daemonRechecked = false;
              if (
                selectedComputer.status === "online" &&
                desktop?.status?.computerId === selectedComputer.computer_id
              ) {
                // The desktop bridge owns the local daemon control socket.
                // Browsers and remote Computers fall back to invalidating the
                // TeamHub status queries below because they have no local
                // control-plane connection.
                daemonRechecked = await desktop.recheckRuntimeHealth();
              }
              await Promise.all([
                queryClient.invalidateQueries({
                  queryKey: localComputersQueryKey(tenantId),
                }),
                queryClient.invalidateQueries({
                  queryKey: modelSourceQueryKey(
                    tenantId,
                    selectedComputer.computer_id,
                  ),
                }),
                ...(selectedComputer.platform === "darwin"
                  ? [
                      queryClient.invalidateQueries({
                        queryKey: computerPermissionsQueryKey(
                          tenantId,
                          selectedComputer.computer_id,
                        ),
                      }),
                    ]
                  : []),
              ]);
              return daemonRechecked;
            }}
            onRemove={() => {
              removeMutation.reset();
              setRemoveComputerId(selectedComputer.computer_id);
            }}
            permissionSummary={permissionSummary}
            tenantId={tenantId}
          />
        ) : null}
        {tailscaleMeshBridge ? (
          <DesktopTailscaleMeshSection bridge={tailscaleMeshBridge} />
        ) : null}
        <OpenKitchenSessionsSection />
      </div>

      {setupOpen && tailscaleMeshBridge ? (
        <DesktopConnectComputerDialog
          bridge={tailscaleMeshBridge}
          connected={setupConnected}
          onClose={closeSetup}
          onResetConnected={resetSetupConnected}
          tenantId={tenantId}
        />
      ) : cliInstallAvailable && setupOpen ? (
        <ConnectComputerDialog
          tenantId={tenantId}
          connected={setupConnected}
          onClose={closeSetup}
          onDone={closeSetup}
        />
      ) : null}
      {removeComputer ? (
        <RemoveComputerDialog
          agents={removeAgents}
          computer={removeComputer}
          computers={inventory.items}
          error={removeMutation.error}
          onClose={() => setRemoveComputerId(null)}
          onConfirm={() => {
            if (removePendingRef.current || removeMutation.isPending) return;
            removePendingRef.current = true;
            removeMutation.mutate(removeComputer.computer_id);
          }}
          onConnect={
            canConnectComputer
              ? () => {
                  setRemoveComputerId(null);
                  openSetup();
                }
              : undefined
          }
          pending={removeMutation.isPending}
          tenantId={tenantId}
        />
      ) : null}
    </>
  );
}
